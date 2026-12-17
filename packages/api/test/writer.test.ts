import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  type Actor,
  CANCELED_BY_OVERSEER,
  CANCELED_BY_USER,
  createClient,
  EXTRACTION_QUESTION,
  FEED_PAGE_MAX,
  type FeedEvent,
  STOPPED_BY_OVERSEER,
  STOPPED_BY_USER,
  type Via,
  WRITER_HEADERS,
} from "@watchtower/contract";
import { extractions, watches } from "../src/db/schema.ts";
import { agentRun, issueInput, questionInput, setup, syncTodo, TOKEN } from "./helpers.ts";

// The writer of a request from the headers of the overseer (ADR 0040, WT-865).

type Setup = Awaited<ReturnType<typeof setup>>;

const SHA = "a".repeat(40);
const extraction = { title: "Retry the Linear sync", body: "It stops after one error.", team: "WT" } as const;
const settings = { base: 1, note: "by the overseer", settings: {} };

// A client of the app that sends the headers on each request.
function clientWith(app: Setup["app"], headers: Record<string, string>) {
  return createClient({
    baseUrl: "http://watchtower.test",
    token: TOKEN,
    fetch: (input, init) => {
      const all = new Headers(init?.headers);
      for (const [name, value] of Object.entries(headers)) all.set(name, value);
      return Promise.resolve(app.request(input instanceof Request ? input : String(input), { ...init, headers: all }));
    },
  });
}

// A request with the headers, as call of setup gives it.
async function callWith(app: Setup["app"], method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function feed(client: ReturnType<typeof createClient>, actor?: Actor): Promise<FeedEvent[]> {
  const page = await client.feed({ limit: FEED_PAGE_MAX, actor });
  expect(page.next).toBeNull();
  return page.events;
}

const OVERSEER = { [WRITER_HEADERS.actor]: "overseer" };
const ON_BEHALF = { [WRITER_HEADERS.actor]: "overseer", [WRITER_HEADERS.onBehalf]: "user" };

// Contract table 1: the headers, and the actor and the via of the write.
// userAnswer: the status of an answer to a question of the user (Question.owner).
const WRITERS: { name: string; headers: Record<string, string>; actor: "user" | "overseer"; via: Via; userAnswer: 200 | 409 }[] = [
  { name: "no header (the web, a script)", headers: {}, actor: "user", via: null, userAnswer: 200 },
  { name: "X-Watchtower-Actor: overseer", headers: OVERSEER, actor: "overseer", via: "overseer", userAnswer: 409 },
  { name: "X-Watchtower-Actor: overseer and X-Watchtower-On-Behalf: user", headers: ON_BEHALF, actor: "user", via: "overseer", userAnswer: 200 },
];

describe.each(WRITERS)("the writes of table 2 with $name", ({ headers, actor, via, userAnswer }) => {
  it("POST /questions/:id/answer on a question of the user: only the answer of the user, and a wakeup only then", async () => {
    const { app, call, client } = await setup();
    const run = await agentRun(client, "WT-1");
    const question = await client.questions.create({ ...questionInput(run.id), owner: "user", ownerReason: "needs a GitHub token" });
    const res = await callWith(app, "POST", `/questions/${question.id}/answer`, headers, { optionKey: "a", text: null });
    expect(res.status).toBe(userAnswer);
    expect((await client.questions.get(question.id)).status).toBe(userAnswer === 200 ? "answered" : "open");
    expect((await call("GET", "/wakeups?team=WT")).body).toHaveLength(userAnswer === 200 ? 1 : 0);
  });

  it("POST /questions/:id/answer: answer.answeredBy and answer.via, and question-answered", async () => {
    const { app, client } = await setup();
    const writer = clientWith(app, headers);
    const run = await agentRun(client, "WT-1");
    const question = await client.questions.create(questionInput(run.id));
    const answered = await writer.questions.answer(question.id, { optionKey: "a", text: null });
    expect(answered.answer).toMatchObject({ answeredBy: actor, via });
    expect((await client.questions.get(question.id)).answer).toMatchObject({ answeredBy: actor, via });
    const event = (await feed(client)).find((e) => e.id === `question:${question.id}-answered`);
    expect(event).toMatchObject({ actor, via, kind: "question-answered" });
  });

  it("POST /extractions/:id/file, /drop and /fix-here: decidedBy and decidedVia, the extraction events and the Fix here message", async () => {
    const { app, call, client } = await setup();
    const writer = clientWith(app, headers);
    const run = await agentRun(client, "WT-1");
    await client.runs.update(run.id, { worktree: "/wt/WT-1", branch: "wt-1", sdkSessionId: "sdk-1" });
    const filed = await client.extractions.record({ runId: run.id, ...extraction, title: "Filed one" });
    await writer.extractions.file(filed.id);
    // The link of the runner keeps the decision.
    await client.extractions.link(filed.id, { issue: "WT-200" });
    const dropped = await client.extractions.record({ runId: run.id, ...extraction, title: "Dropped one" });
    await writer.extractions.drop(dropped.id);
    const fixed = await client.extractions.record({ runId: run.id, ...extraction, title: "Fixed one" });
    await writer.extractions.fixHere(fixed.id);
    await client.extractions.fixed(fixed.id, { runId: run.id, sha: SHA });
    for (const e of [filed, dropped, fixed]) {
      expect(await client.extractions.get(e.id)).toMatchObject({ decidedBy: actor, decidedVia: via });
    }
    const events = await feed(client);
    expect(events.find((e) => e.id === `extraction:${filed.id}-filed`)).toMatchObject({ actor, via });
    expect(events.find((e) => e.id === `extraction:${dropped.id}-dropped`)).toMatchObject({ actor, via });
    expect(events.find((e) => e.id === `extraction:${fixed.id}-fixed`)).toMatchObject({ actor, via });
    // Message does not show the actor and the via.
    const [message] = (await call("GET", `/watches/${run.watchId}/messages`)).body.filter((m: { author: string }) => m.author === "user");
    expect(message).toMatchObject({ author: "user" });
    expect(Object.keys(message)).not.toContain("actor");
    expect(Object.keys(message)).not.toContain("via");
    expect(events.find((e) => e.id === `message:${message!.id}-message`)).toMatchObject({ actor, via, kind: "message" });
  });

  it("POST /extractions/:id/file with then scope, then the link: the started watch has the writer of File, and watch-started", async () => {
    const { app, client } = await setup();
    const writer = clientWith(app, headers);
    const run = await agentRun(client, "WT-1");
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    await writer.extractions.file(recorded.id, { then: "scope" });
    // The runner links the issue with no header.
    const linked = await client.extractions.link(recorded.id, { issue: "WT-200" });
    expect(linked.startedWatchId).not.toBeNull();
    expect(await client.watches.get(linked.startedWatchId!)).toMatchObject({ issue: "WT-200", startedBy: actor, startedVia: via });
    const event = (await feed(client)).find((e) => e.id === `watch:${linked.startedWatchId}-started`);
    expect(event).toMatchObject({ actor, via, kind: "watch-started" });
  });

  it.each([
    ["scope", "Backlog"],
    ["dev", "Todo"],
  ] as const)("POST /sightings/:id/decision with %s: the started watch has the writer, and watch-started", async (action, status) => {
    const { app, client } = await setup();
    const writer = clientWith(app, headers);
    // The first sync of WT, then a new issue that waits for work: a sighting.
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    await client.issues.upsert([issueInput({ key: "WT-2", status, updatedAt: new Date(Date.now() + 60_000).toISOString() })]);
    const [sighting] = await client.sightings.list({ status: "open" });
    const decided = await writer.sightings.decide(sighting!.id, { action, message: null });
    expect(await client.watches.get(decided.watchId!)).toMatchObject({ issue: "WT-2", startedBy: actor, startedVia: via });
    const id = `watch:${decided.watchId}-started`;
    expect((await feed(client)).find((e) => e.id === id)).toMatchObject({ actor, via, kind: "watch-started" });
    expect((await feed(client, "watchtower")).find((e) => e.id === id)).toBeUndefined();
  });

  it("POST /watches/:id/messages and POST /chats/:id/messages: the message event, and the author stays user", async () => {
    const { app, client } = await setup();
    const writer = clientWith(app, headers);
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const { chat } = await client.chats.start({ prompt: "Look into the logs" });
    const toWatch = await writer.watches.addMessage(watch.id, { text: "Go on" });
    const toChat = await writer.chats.send(chat.id, { text: "And the runner logs" });
    expect(toWatch.author).toBe("user");
    expect(toChat.author).toBe("user");
    const events = await feed(client);
    expect(events.find((e) => e.id === `message:${toWatch.id}-message`)).toMatchObject({ actor, via });
    expect(events.find((e) => e.id === `message:${toChat.id}-message`)).toMatchObject({ actor, via });
  });

  it("POST /watches and POST /chats: startedBy and startedVia, and watch-started and chat-started", async () => {
    const { app, client } = await setup();
    const writer = clientWith(app, headers);
    const { watch } = await writer.watches.create({ issue: "WT-1" }, { team: "WT" });
    const { chat } = await writer.chats.start({ prompt: "Look into the logs" });
    expect(watch).toMatchObject({ startedBy: actor, startedVia: via });
    expect(chat).toMatchObject({ startedBy: actor, startedVia: via });
    expect(await client.watches.get(watch.id)).toMatchObject({ startedBy: actor, startedVia: via });
    expect(await client.chats.get(chat.id)).toMatchObject({ startedBy: actor, startedVia: via });
    const events = await feed(client);
    expect(events.find((e) => e.id === `watch:${watch.id}-started`)).toMatchObject({ actor, via });
    expect(events.find((e) => e.id === `chat:${chat.id}-started`)).toMatchObject({ actor, via });
  });

  it("POST /extractions/:id/chat and POST /asks/:id/chat: startedBy and startedVia of the new chat, and chat-started", async () => {
    const { app, client } = await setup();
    const writer = clientWith(app, headers);
    const run = await agentRun(client, "WT-1");
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    const ask = await client.asks.record({ runId: run.id, title: "Set LINEAR_TOKEN", body: "Put the token in .env." });
    const ofExtraction = (await writer.extractions.chat(recorded.id)).chat;
    const ofAsk = (await writer.asks.chat(ask.id)).chat;
    for (const chat of [ofExtraction, ofAsk]) {
      expect(chat).toMatchObject({ startedBy: actor, startedVia: via });
      expect(await client.chats.get(chat.id)).toMatchObject({ startedBy: actor, startedVia: via });
    }
    const events = await feed(client);
    expect(events.find((e) => e.id === `chat:${ofExtraction.id}-started`)).toMatchObject({ actor, via });
    expect(events.find((e) => e.id === `chat:${ofAsk.id}-started`)).toMatchObject({ actor, via });
  });

  it("POST /runs/:id/stop, POST /watches/:id/done and POST /chats/:id/close: run-failed, watch-done and chat-closed", async () => {
    const { app, call, client } = await setup();
    const writer = clientWith(app, headers);
    const run = await agentRun(client, "WT-1");
    const chatRun = await agentRun(client, null);
    const watch = { id: run.watchId! };
    const chat = { run: chatRun, chat: { id: chatRun.chatId! } };
    await writer.runs.stop(run.id);
    await writer.runs.stop(chatRun.id);
    await writer.watches.done(watch.id);
    await writer.chats.close(chat.chat.id);
    // Watch, Chat and Run do not show who marked done, closed or stopped.
    const keys = async (path: string) => Object.keys((await call("GET", path)).body);
    expect(await keys(`/watches/${watch.id}`)).not.toContain("doneBy");
    expect(await keys(`/watches/${watch.id}`)).not.toContain("doneVia");
    expect(await keys(`/chats/${chat.chat.id}`)).not.toContain("closedBy");
    expect(await keys(`/chats/${chat.chat.id}`)).not.toContain("closedVia");
    expect(await keys(`/runs/${run.id}`)).not.toContain("stoppedBy");
    expect(await keys(`/runs/${run.id}`)).not.toContain("stoppedVia");
    const events = await feed(client);
    expect(events.find((e) => e.id === `run:${run.id}-failed`)).toMatchObject({ actor, via });
    expect(events.find((e) => e.id === `run:${chat.run.id}-failed`)).toMatchObject({ actor, via });
    expect(events.find((e) => e.id === `watch:${watch.id}-done`)).toMatchObject({ actor, via, text: "Mark done." });
    expect(events.find((e) => e.id === `chat:${chat.chat.id}-closed`)).toMatchObject({ actor, via });
  });

  it("POST /runs/:id/stop: run.error and the detail of run-failed name the overseer only for a stop of the overseer", async () => {
    const { app, client } = await setup();
    const run = await agentRun(client, "WT-1");
    const stopped = await clientWith(app, headers).runs.stop(run.id);
    const error = actor === "overseer" ? STOPPED_BY_OVERSEER : STOPPED_BY_USER;
    expect(stopped).toMatchObject({ status: "failed", error });
    expect((await client.runs.get(run.id)).error).toBe(error);
    const event = (await feed(client)).find((e) => e.id === `run:${run.id}-failed`);
    expect(event).toMatchObject({ actor, via, kind: "run-failed", detail: error });
  });

  it("POST /runs/:id/cancel: run.error, and the actor, the via and the detail of run-failed", async () => {
    const { app, client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const canceled = await clientWith(app, headers).runs.cancel(run.id);
    const error = actor === "overseer" ? CANCELED_BY_OVERSEER : CANCELED_BY_USER;
    expect(canceled).toMatchObject({ status: "failed", error });
    const event = (await feed(client)).find((e) => e.id === `run:${run.id}-failed`);
    expect(event).toMatchObject({ actor, via, kind: "run-failed", text: "Scoping run canceled.", detail: error });
    expect((await feed(client, "user")).some((e) => e.id === `run:${run.id}-failed`)).toBe(actor === "user");
  });
});

// A parent watch of WT-1: a scoping run publishes a draft with the child WT-2 and ends done, and an unfiled extraction
// keeps the watch open (isPublishedParent). With no extraction, /drafts/:root/publish/done closes the watch
// (closePublishedParent).
async function openParent({ client, call }: Setup, { withExtraction = true } = {}) {
  const { run } = await client.watches.create({ issue: "WT-1", kind: "scoping" }, { team: "WT" });
  await client.runs.update(run.id, { status: "running" });
  const members = [
    { key: "WT-1", updatedAt: "2026-10-20T10:00:00.000Z" },
    { key: "WT-2", updatedAt: "2026-10-21T10:00:00.000Z" },
  ];
  await client.drafts.open("WT-1", { runId: run.id, members });
  const markdown = "## What\nStore runs.\n\n## Scope\nThe API.\n\n## Done when\nTests pass.\n\n## Open\nNone.";
  for (const ref of ["WT-1", "WT-2"]) {
    const saved = await call("PUT", `/drafts/WT-1/docs/${ref}`, { runId: run.id, turn: "t1", title: "A title", markdown, ref, action: "update" });
    expect(saved.status).toBe(200);
  }
  const recorded = withExtraction ? await client.extractions.record({ runId: run.id, ...extraction }) : null;
  await client.runs.update(run.id, { status: "done" });
  await client.drafts.complete("WT-1");
  const wakeup = (await client.wakeups.pending({ team: "WT" })).find((w) => w.reason === "scoping-complete");
  await client.drafts.published("WT-1", { runId: run.id, wakeupId: wakeup!.id });
  if (withExtraction) expect((await client.watches.get(run.watchId!)).doneAt).toBeNull();
  return { watchId: run.watchId!, extractionId: recorded?.id ?? "" };
}

// An ops watch that ended its run done, and an unfiled extraction that keeps it open.
async function openOps({ client }: Setup) {
  const { run } = await client.ops.start({ action: "pull", team: "WT" });
  await client.runs.claim({ kind: "ops", team: "WT" });
  const recorded = await client.extractions.record({ runId: run.id, ...extraction });
  await client.runs.update(run.id, { status: "done" });
  expect((await client.watches.get(run.watchId!)).doneAt).toBeNull();
  return { watchId: run.watchId!, extractionId: recorded.id };
}

// watch-done of the watch in GET /feed: the actor, the via and the text, and whether GET /feed?actor=user has it.
async function expectWatchDone(
  client: Setup["client"],
  watchId: string,
  { actor, via, text, user }: { actor: Actor; via: Via; text: string; user: boolean },
) {
  expect((await client.watches.get(watchId)).doneAt).not.toBeNull();
  const event = (await feed(client)).find((e) => e.id === `watch:${watchId}-done`);
  expect(event).toMatchObject({ actor, via, text, kind: "watch-done" });
  const users = (await feed(client, "user")).find((e) => e.id === `watch:${watchId}-done`);
  if (user) expect(users).toMatchObject({ actor: "user", via, text });
  else expect(users).toBeUndefined();
}

// The close of Watch Tower after the last extraction (closeIfNoBlocker): not in the feed of the user.
const NO_WORK = { actor: "watchtower", via: null, text: "Closed with no work left.", user: false } as const;

// The Drop or the File of the last unfiled extraction closes the watch (closeIfNoBlocker). The close is a close of
// Watch Tower, and the Drop or the File keeps its writer.
describe.each(WRITERS)("the close of a watch after its last extraction with $name", ({ headers, actor, via }) => {
  async function expectDecided(client: Setup["client"], extractionId: string, status: "dropped" | "filed") {
    const id = `extraction:${extractionId}-${status}`;
    expect((await feed(client)).find((e) => e.id === id)).toMatchObject({ actor, via });
    const users = (await feed(client, "user")).find((e) => e.id === id);
    if (actor === "overseer") expect(users).toBeUndefined();
    else expect(users).toMatchObject({ actor: "user", via });
  }

  it("Drop of the last extraction of a published parent watch: watch-done of watchtower, extraction-dropped of the writer", async () => {
    const t = await setup();
    const { watchId, extractionId } = await openParent(t);
    await clientWith(t.app, headers).extractions.drop(extractionId);
    await expectWatchDone(t.client, watchId, NO_WORK);
    await expectDecided(t.client, extractionId, "dropped");
  });

  it("Drop of the last extraction of an ops watch: watch-done of watchtower, extraction-dropped of the writer", async () => {
    const t = await setup();
    const { watchId, extractionId } = await openOps(t);
    await clientWith(t.app, headers).extractions.drop(extractionId);
    await expectWatchDone(t.client, watchId, NO_WORK);
    await expectDecided(t.client, extractionId, "dropped");
  });

  it("the link of the last extraction, after File: watch-done of watchtower, extraction-filed of the writer of File", async () => {
    const t = await setup();
    const { watchId, extractionId } = await openOps(t);
    await clientWith(t.app, headers).extractions.file(extractionId);
    // The runner links the issue with no header.
    await t.client.extractions.link(extractionId, { issue: "WT-200" });
    await expectWatchDone(t.client, watchId, NO_WORK);
    await expectDecided(t.client, extractionId, "filed");
  });
});

// The rows of the Contract table of WT-880 that the describe above does not cover.
describe("watch-done in GET /feed for each way that a watch closes", () => {
  it.each(WRITERS)("Mark done with $name: the writer, and in the feed of the user only for the actor user", async ({ headers, actor, via }) => {
    const { app, client } = await setup();
    const run = await agentRun(client, "WT-1");
    await client.runs.update(run.id, { status: "done" });
    await clientWith(app, headers).watches.done(run.watchId!);
    await expectWatchDone(client, run.watchId!, { actor, via, text: "Mark done.", user: actor === "user" });
  });

  it("the merge of the PR: watchtower, Closed on merge., not in the feed of the user", async () => {
    const { client } = await setup();
    const run = await agentRun(client, "WT-1");
    const prUrl = "https://github.com/buzdyk/watchtower/pull/1";
    await client.watches.setPr(run.watchId!, { prUrl });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.merged(run.watchId!, { prUrl, mergedAt: "2026-11-14T00:00:00.000Z" });
    await expectWatchDone(client, run.watchId!, { actor: "watchtower", via: null, text: "Closed on merge.", user: false });
  });

  it("the end of an ops run: doneBy watchtower, Closed at the end of the run., not in the feed of the user", async () => {
    const { client, db } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    const [row] = await db.select({ doneBy: watches.doneBy, doneVia: watches.doneVia }).from(watches).where(eq(watches.id, run.watchId!));
    expect(row).toEqual({ doneBy: "watchtower", doneVia: null });
    await expectWatchDone(client, run.watchId!, { actor: "watchtower", via: null, text: "Closed at the end of the run.", user: false });
  });

  it("the Drop of Jev of the last extraction: watch-done of watchtower, not in the feed of the user", async () => {
    const t = await setup({ extractionAuto: true });
    const { watchId, extractionId } = await openOps(t);
    const probabilities = { file: 0.02, drop: 0.92, fix: 0.02, scope: 0.02, dev: 0.02 };
    await t.client.extractions.addHint(extractionId, { question: EXTRACTION_QUESTION, model: "jev-latest@1.14.0", probabilities });
    expect(await t.client.extractions.get(extractionId)).toMatchObject({ status: "dropped", decidedBy: "jev" });
    await expectWatchDone(t.client, watchId, NO_WORK);
  });

  it("the link of the last extraction with no decider: watch-done of watchtower, not in the feed of the user", async () => {
    const t = await setup();
    const { watchId, extractionId } = await openOps(t);
    await t.client.extractions.file(extractionId);
    await t.db.update(extractions).set({ decidedBy: null, decidedVia: null }).where(eq(extractions.id, extractionId));
    await t.client.extractions.link(extractionId, { issue: "WT-200" });
    await expectWatchDone(t.client, watchId, NO_WORK);
  });

  it("closePublishedParent at /drafts/:root/publish/done: watch-done of watchtower, not in the feed of the user", async () => {
    const t = await setup();
    const { watchId } = await openParent(t, { withExtraction: false });
    await expectWatchDone(t.client, watchId, NO_WORK);
  });

  it("a null doneBy that is not a merge or a run (an end from before the columns): the user, Mark done., in the feed of the user", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    await syncTodo(client);
    await client.issues.remove(["WT-1"], { team: "WT" });
    await db.update(watches).set({ doneBy: null, doneVia: null, doneReason: null }).where(eq(watches.id, run.watchId!));
    await expectWatchDone(client, run.watchId!, { actor: "user", via: null, text: "Mark done.", user: true });
  });
});

describe("the merge of the PR of a watch", () => {
  it("a Fix here of the overseer goes back to unfiled with no decidedBy and no decidedVia", async () => {
    const { app, client } = await setup();
    const overseer = clientWith(app, OVERSEER);
    const run = await agentRun(client, "WT-1");
    await client.runs.update(run.id, { worktree: "/wt/WT-1", branch: "wt-1", sdkSessionId: "sdk-1" });
    const prUrl = "https://github.com/buzdyk/watchtower/pull/1";
    await client.watches.setPr(run.watchId!, { prUrl });
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    await overseer.extractions.fixHere(recorded.id);
    expect(await client.extractions.get(recorded.id)).toMatchObject({ status: "fixing", decidedBy: "overseer", decidedVia: "overseer" });
    await client.watches.merged(run.watchId!, { prUrl, mergedAt: "2026-11-14T00:00:00.000Z" });
    expect(await client.extractions.get(recorded.id)).toMatchObject({ status: "unfiled", decidedBy: null, decidedVia: null });
  });
});

describe("the headers of the overseer", () => {
  it("a start of the runner keeps its starter, with no via", async () => {
    const { app } = await setup();
    const writer = clientWith(app, OVERSEER);
    const { watch } = await writer.watches.create({ issue: "WT-1", startedBy: "watchtower" }, { team: "WT" });
    expect(watch).toMatchObject({ startedBy: "watchtower", startedVia: null });
  });

  it("startedBy overseer in the body of POST /watches and POST /chats, with no header: 400, and no watch and no chat", async () => {
    const { app, client } = await setup();
    const watch = await callWith(app, "POST", "/watches?team=WT", {}, { issue: "WT-1", startedBy: "overseer" });
    const chat = await callWith(app, "POST", "/chats", {}, { prompt: "Look into the logs", startedBy: "overseer" });
    expect(watch.status).toBe(400);
    expect(chat.status).toBe(400);
    expect(await client.watches.list()).toEqual([]);
    expect(await client.chats.list()).toEqual([]);
  });

  it("X-Watchtower-Actor with another value: 400", async () => {
    const { app } = await setup();
    for (const value of ["user", "agent", "Overseer", ""]) {
      const res = await callWith(app, "POST", "/chats", { [WRITER_HEADERS.actor]: value }, { prompt: "Look into the logs" });
      expect(res.status).toBe(400);
      expect(res.body.issues).toEqual([{ path: WRITER_HEADERS.actor, message: `${WRITER_HEADERS.actor} takes only overseer` }]);
    }
  });

  it("X-Watchtower-On-Behalf without X-Watchtower-Actor: overseer, or with a value other than user: 400", async () => {
    const { app, client } = await setup();
    const cases: Record<string, string>[] = [
      { [WRITER_HEADERS.onBehalf]: "user" },
      { [WRITER_HEADERS.actor]: "agent", [WRITER_HEADERS.onBehalf]: "user" },
      { [WRITER_HEADERS.actor]: "overseer", [WRITER_HEADERS.onBehalf]: "overseer" },
    ];
    for (const headers of cases) {
      const res = await callWith(app, "POST", "/chats", headers, { prompt: "Look into the logs" });
      expect(res.status).toBe(400);
    }
    expect(await client.chats.list()).toEqual([]);
  });

  it("either header on POST /teams/:team/settings/versions: 403, and no version", async () => {
    const { app, call } = await setup();
    for (const headers of [OVERSEER, ON_BEHALF]) {
      const res = await callWith(app, "POST", "/teams/WT/settings/versions", headers, settings);
      expect(res).toEqual({ status: 403, body: { error: "only a person writes the settings" } });
    }
    expect((await call("GET", "/teams/WT/settings/versions")).body).toHaveLength(1);
  });

  it("either header on POST and DELETE /team-tokens: 403, and no token made or revoked; GET lists as before", async () => {
    const { app, call } = await setup();
    const made = await call("POST", "/team-tokens", { team: "NS" });
    expect(made.status).toBe(201);
    const only = { status: 403, body: { error: "only a person makes and revokes tokens" } };
    for (const headers of [OVERSEER, ON_BEHALF]) {
      expect(await callWith(app, "POST", "/team-tokens", headers, { team: "WT" })).toEqual(only);
      expect(await callWith(app, "DELETE", `/team-tokens/${made.body.id}`, headers)).toEqual(only);
      const list = await callWith(app, "GET", "/team-tokens", headers);
      expect(list.status).toBe(200);
      expect(list.body).toEqual([{ ...made.body, token: undefined }].map(({ token: _, ...t }) => t));
    }
    expect((await call("DELETE", `/team-tokens/${made.body.id}`)).status).toBe(200);
  });

  it("GET /feed?actor=user has no event of the overseer and has the on-behalf write with via overseer; ?actor=overseer has the overseer", async () => {
    const { app, client } = await setup();
    const overseer = clientWith(app, OVERSEER);
    const onBehalf = clientWith(app, ON_BEHALF);
    const run = await agentRun(client, "WT-1");
    const byOverseer = await client.questions.create(questionInput(run.id));
    await overseer.questions.answer(byOverseer.id, { optionKey: "a", text: null });
    const run2 = await agentRun(client, "WT-2");
    const forUser = await client.questions.create(questionInput(run2.id));
    await onBehalf.questions.answer(forUser.id, { optionKey: "a", text: null });

    const users = await feed(client, "user");
    expect(users.every((e) => e.actor === "user")).toBe(true);
    expect(users.find((e) => e.id === `question:${byOverseer.id}-answered`)).toBeUndefined();
    expect(users.find((e) => e.id === `question:${forUser.id}-answered`)).toMatchObject({ actor: "user", via: "overseer" });

    const overseers = await feed(client, "overseer");
    expect(overseers.map((e) => e.id)).toEqual([`question:${byOverseer.id}-answered`]);
    expect(overseers[0]).toMatchObject({ actor: "overseer", via: "overseer" });
  });
});

// Mark done writes the writer to doneBy and doneVia, and a close of Watch Tower with no work left (closeIfNoBlocker)
// writes watchtower and null. A reopen clears them. The end of an issue that leaves its team (endWatchesOf) writes
// watchtower and the doneReason left-team. The merge writes null. Each other write of doneAt writes
// doneReason null.
describe("doneBy and doneVia after a reopen and after an end that is not Mark done", () => {
  async function doneOf(db: Setup["db"], id: string) {
    const [row] = await db.select({ doneBy: watches.doneBy, doneVia: watches.doneVia }).from(watches).where(eq(watches.id, id));
    return row;
  }
  async function reasonOf(db: Setup["db"], id: string) {
    const [row] = await db.select({ doneReason: watches.doneReason }).from(watches).where(eq(watches.id, id));
    return row!.doneReason;
  }

  it("Mark done of the overseer, a reopen of the user, then the issue leaves the team: watch-done has the actor watchtower", async () => {
    const { app, client, db } = await setup();
    const overseer = clientWith(app, OVERSEER);
    const run = await agentRun(client, "WT-1");
    await syncTodo(client);
    await client.runs.update(run.id, { status: "done" });
    await overseer.watches.done(run.watchId!);
    expect(await doneOf(db, run.watchId!)).toEqual({ doneBy: "overseer", doneVia: "overseer" });
    await client.watches.reopen(run.watchId!);
    expect(await doneOf(db, run.watchId!)).toEqual({ doneBy: null, doneVia: null });
    await client.issues.remove(["WT-1"], { team: "WT" });
    expect(await doneOf(db, run.watchId!)).toEqual({ doneBy: "watchtower", doneVia: null });
    expect(await reasonOf(db, run.watchId!)).toBe("left-team");
    const event = (await feed(client)).find((e) => e.id === `watch:${run.watchId}-done`);
    expect(event).toMatchObject({ actor: "watchtower", via: null, kind: "watch-done", text: "Closed: the issue left its team." });
  });

  it("Mark done of the overseer, a question of the run opens the watch again (reopenForRun), then closeIfNoBlocker: watch-done has the actor watchtower", async () => {
    const { app, client, db } = await setup();
    const overseer = clientWith(app, OVERSEER);
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.reopen(run.watchId!);
    await overseer.watches.done(run.watchId!);
    expect(await doneOf(db, run.watchId!)).toEqual({ doneBy: "overseer", doneVia: "overseer" });
    const question = await client.questions.create(questionInput(run.id));
    expect((await client.watches.get(run.watchId!)).doneAt).toBeNull();
    expect(await doneOf(db, run.watchId!)).toEqual({ doneBy: null, doneVia: null });
    await client.questions.answer(question.id, { optionKey: "a", text: null });
    for (const w of await client.wakeups.pending({ team: "WT", kind: "ops" })) await client.wakeups.ack(w.id);
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    // The drop of the last unfiled extraction closes the ops watch (closeAfterExtraction, closeIfNoBlocker).
    await client.extractions.drop(recorded.id);
    expect((await client.watches.get(run.watchId!)).doneAt).not.toBeNull();
    expect(await doneOf(db, run.watchId!)).toEqual({ doneBy: "watchtower", doneVia: null });
    await expectWatchDone(client, run.watchId!, NO_WORK);
  });

  it("a reopen for a run (reopenForRun), then closeIfNoBlocker, on a watch with the doneReason left-team: each writes it null", async () => {
    const { client, db } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    const left = { doneBy: "watchtower", doneVia: null, doneReason: "left-team" } as const;
    await db.update(watches).set(left).where(eq(watches.id, run.watchId!));
    const question = await client.questions.create(questionInput(run.id));
    expect((await client.watches.get(run.watchId!)).doneAt).toBeNull();
    expect(await reasonOf(db, run.watchId!)).toBeNull();
    await client.questions.answer(question.id, { optionKey: "a", text: null });
    for (const w of await client.wakeups.pending({ team: "WT", kind: "ops" })) await client.wakeups.ack(w.id);
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    await db.update(watches).set({ doneReason: "left-team" }).where(eq(watches.id, run.watchId!));
    await client.extractions.drop(recorded.id);
    expect((await client.watches.get(run.watchId!)).doneAt).not.toBeNull();
    expect(await reasonOf(db, run.watchId!)).toBeNull();
    expect(await doneOf(db, run.watchId!)).toEqual({ doneBy: "watchtower", doneVia: null });
    await expectWatchDone(client, run.watchId!, NO_WORK);
  });

  it("the link of the last extraction after a File of Jev: doneBy watchtower and doneVia null", async () => {
    const t = await setup();
    const { watchId, extractionId } = await openOps(t);
    await t.client.extractions.file(extractionId);
    await t.db.update(extractions).set({ decidedBy: "jev", decidedVia: null }).where(eq(extractions.id, extractionId));
    await t.client.extractions.link(extractionId, { issue: "WT-200" });
    expect((await t.client.watches.get(watchId)).doneAt).not.toBeNull();
    expect(await doneOf(t.db, watchId)).toEqual({ doneBy: "watchtower", doneVia: null });
    await expectWatchDone(t.client, watchId, NO_WORK);
  });

  it("a Drop with no header writes watchtower over a value in the row; the end of an issue that leaves the team writes watchtower; the merge writes null", async () => {
    const { client, db } = await setup();
    const stale = { doneBy: "overseer", doneVia: "overseer" } as const;
    // closeIfNoBlocker: the drop of the last unfiled extraction of an ops watch, by the user.
    const { run: ops } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    const recorded = await client.extractions.record({ runId: ops.id, ...extraction });
    await client.runs.update(ops.id, { status: "done" });
    await db.update(watches).set(stale).where(eq(watches.id, ops.watchId!));
    await client.extractions.drop(recorded.id);
    expect((await client.watches.get(ops.watchId!)).doneAt).not.toBeNull();
    expect(await doneOf(db, ops.watchId!)).toEqual({ doneBy: "watchtower", doneVia: null });
    // endWatchesOf: the issue leaves the team.
    const left = await agentRun(client, "WT-1");
    await db.update(watches).set(stale).where(eq(watches.id, left.watchId!));
    await client.issues.remove(["WT-1"], { team: "WT" });
    expect(await doneOf(db, left.watchId!)).toEqual({ doneBy: "watchtower", doneVia: null });
    // markMerged: the merge of the PR of the watch.
    await client.issues.upsert([issueInput({ key: "WT-2" })]);
    const merged = await agentRun(client, "WT-2");
    const prUrl = "https://github.com/buzdyk/watchtower/pull/1";
    await client.watches.setPr(merged.watchId!, { prUrl });
    await client.runs.update(merged.id, { status: "done" });
    await db.update(watches).set(stale).where(eq(watches.id, merged.watchId!));
    await client.watches.merged(merged.watchId!, { prUrl, mergedAt: "2026-11-14T00:00:00.000Z" });
    expect((await client.watches.get(merged.watchId!)).doneAt).not.toBeNull();
    expect(await doneOf(db, merged.watchId!)).toEqual({ doneBy: null, doneVia: null });
    const events = await feed(client);
    expect(events.find((e) => e.id === `watch:${ops.watchId}-done`)).toMatchObject({ actor: "watchtower", via: null, text: "Closed with no work left." });
    expect(events.find((e) => e.id === `watch:${left.watchId}-done`)).toMatchObject({ actor: "watchtower", via: null, text: "Closed: the issue left its team." });
  });

  it("the issue leaves, comes back with the same key, reopen, then Mark done: doneReason null after each, and watch-done is a Mark done of the user", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    await client.issues.remove(["WT-1"], { team: "WT" });
    expect(await reasonOf(db, run.watchId!)).toBe("left-team");
    await client.issues.upsert([issueInput({ key: "WT-1", updatedAt: "2026-10-03T00:00:00.000Z" })]);
    await client.watches.reopen(run.watchId!);
    expect(await reasonOf(db, run.watchId!)).toBeNull();
    // A value in the open watch: only the write of Mark done clears it.
    await db.update(watches).set({ doneReason: "left-team" }).where(eq(watches.id, run.watchId!));
    await client.watches.done(run.watchId!);
    expect(await reasonOf(db, run.watchId!)).toBeNull();
    const event = (await feed(client)).find((e) => e.id === `watch:${run.watchId}-done`);
    expect(event).toMatchObject({ actor: "user", via: null, text: "Mark done." });
  });

  it("the merge of the PR of an open watch with the doneReason left-team (markMerged): doneReason null", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    const prUrl = "https://github.com/buzdyk/watchtower/pull/1";
    await client.watches.setPr(run.watchId!, { prUrl });
    await client.runs.update(run.id, { status: "done" });
    await db.update(watches).set({ doneReason: "left-team" }).where(eq(watches.id, run.watchId!));
    await client.watches.merged(run.watchId!, { prUrl, mergedAt: "2026-11-14T00:00:00.000Z" });
    expect((await client.watches.get(run.watchId!)).doneAt).not.toBeNull();
    expect(await reasonOf(db, run.watchId!)).toBeNull();
    const event = (await feed(client)).find((e) => e.id === `watch:${run.watchId}-done`);
    expect(event).toMatchObject({ actor: "watchtower", text: "Closed on merge." });
  });
});
