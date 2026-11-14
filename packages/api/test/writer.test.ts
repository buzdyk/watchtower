import { describe, expect, it } from "vitest";
import { type Actor, createClient, FEED_PAGE_MAX, type FeedEvent, type Via, WRITER_HEADERS } from "@watchtower/contract";
import { agentRun, questionInput, setup, TOKEN } from "./helpers.ts";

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
const WRITERS: { name: string; headers: Record<string, string>; actor: "user" | "overseer"; via: Via }[] = [
  { name: "no header (the web, a script)", headers: {}, actor: "user", via: null },
  { name: "X-Watchtower-Actor: overseer", headers: OVERSEER, actor: "overseer", via: "overseer" },
  { name: "X-Watchtower-Actor: overseer and X-Watchtower-On-Behalf: user", headers: ON_BEHALF, actor: "user", via: "overseer" },
];

describe.each(WRITERS)("the writes of table 2 with $name", ({ headers, actor, via }) => {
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
    // Message does not show the actor and the via: only the feed reads them.
    const [message] = (await call("GET", `/watches/${run.watchId}/messages`)).body.filter((m: { author: string }) => m.author === "user");
    expect(message).toMatchObject({ author: "user" });
    expect(Object.keys(message)).not.toContain("actor");
    expect(Object.keys(message)).not.toContain("via");
    expect(events.find((e) => e.id === `message:${message!.id}-message`)).toMatchObject({ actor, via, kind: "message" });
  });

  it("POST /watches/:id/messages and POST /chats/:id/messages: the message event, and the author stays user", async () => {
    const { app, client } = await setup();
    const writer = clientWith(app, headers);
    const { watch } = await client.watches.create({ issue: "WT-1" });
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
    const { watch } = await writer.watches.create({ issue: "WT-1" });
    const { chat } = await writer.chats.start({ prompt: "Look into the logs" });
    expect(watch).toMatchObject({ startedBy: actor, startedVia: via });
    expect(chat).toMatchObject({ startedBy: actor, startedVia: via });
    expect(await client.watches.get(watch.id)).toMatchObject({ startedBy: actor, startedVia: via });
    expect(await client.chats.get(chat.id)).toMatchObject({ startedBy: actor, startedVia: via });
    const events = await feed(client);
    expect(events.find((e) => e.id === `watch:${watch.id}-started`)).toMatchObject({ actor, via });
    expect(events.find((e) => e.id === `chat:${chat.id}-started`)).toMatchObject({ actor, via });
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
    // Watch, Chat and Run do not show who marked done, closed or stopped: only the feed reads it.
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
});

describe("the headers of the overseer", () => {
  it("a start of the runner keeps its starter, with no via", async () => {
    const { app } = await setup();
    const writer = clientWith(app, OVERSEER);
    const { watch } = await writer.watches.create({ issue: "WT-1", startedBy: "watchtower" });
    expect(watch).toMatchObject({ startedBy: "watchtower", startedVia: null });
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
