import { describe, expect, it } from "vitest";
import { issueInput, questionInput, scopingWatchWithoutIssue, setup } from "./helpers.ts";

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

// A chat is a watch with a chat run (ADR 0011). One chat at a time is open.
describe("chats", () => {
  it("starts a chat for a watch without an issue, with no kind or with kind chat", async () => {
    const { call, client } = await setup();
    const first = await call("POST", "/watches", { prompt: "Write an ADR" });
    expect(first.status).toBe(201);
    expect(first.body.run).toMatchObject({ issue: null, kind: "chat", prompt: "Write an ADR", status: "queued" });
    await client.runs.update(first.body.run.id, { status: "done" });
    await client.watches.done(first.body.watch.id);

    const second = await call("POST", "/watches", { prompt: "Commit the docs", kind: "chat" });
    expect(second.status).toBe(201);
    expect(second.body.run).toMatchObject({ issue: null, kind: "chat" });
  });

  it("returns 400 on kind for a watch without an issue and another kind", async () => {
    const { call, client } = await setup();
    for (const kind of ["scoping", "implementation", "handoff", "merge"]) {
      const { status, body } = await call("POST", "/watches", { prompt: "Look", kind });
      expect(status).toBe(400);
      expect(body.issues.map((i: { path: string }) => i.path)).toEqual(["kind"]);
    }
    expect(await client.watches.list()).toEqual([]);
  });

  it("returns 400 on kind for a chat with an issue", async () => {
    const { call, client } = await setup();
    const { status, body } = await call("POST", "/watches", { issue: "WT-1", kind: "chat" });
    expect(status).toBe(400);
    expect(body.issues.map((i: { path: string }) => i.path)).toEqual(["kind"]);
    expect(await client.watches.list()).toEqual([]);
  });

  it("returns 409 that names the open chat for a second chat, and starts it once the first is done", async () => {
    const { client } = await setup();
    const open = await client.watches.create({ prompt: "Write an ADR" });
    expect(await errorOf(client.watches.create({ prompt: "Another" }))).toMatchObject({
      status: 409,
      body: { error: `chat ${open.watch.id} is not done: mark it done first` },
    });
    expect(await client.watches.list()).toHaveLength(1);
    // A watch with an issue starts as before.
    expect((await client.watches.create({ issue: "WT-1" })).run.kind).toBe("scoping");

    await client.runs.update(open.run.id, { status: "done" });
    await client.watches.done(open.watch.id);
    expect((await client.watches.create({ prompt: "Another" })).run.kind).toBe("chat");
  });

  it("queues a chat run in a chat with no active run, on both routes", async () => {
    const { call, client } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "Write an ADR" });
    await client.runs.update(run.id, { status: "done" });
    const again = await call("POST", `/watches/${watch.id}/runs`, { kind: "chat", prompt: "Go on" });
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ watchId: watch.id, kind: "chat", issue: null, status: "queued" });
    await client.runs.update(again.body.id, { status: "done" });
    const viaRuns = await call("POST", "/runs", { watchId: watch.id, kind: "chat", prompt: "And more" });
    expect(viaRuns.status).toBe(201);
    expect(viaRuns.body).toMatchObject({ kind: "chat" });
  });

  it("returns 400 on kind for a chat run in a watch that is not a chat, on both routes", async () => {
    const { call, client, db } = await setup();
    const withIssue = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(withIssue.run.id, { status: "done" });
    const legacy = await scopingWatchWithoutIssue(client, db);
    await client.runs.update(legacy.run.id, { status: "done" });
    for (const watchId of [withIssue.watch.id, legacy.watch.id]) {
      for (const [path, body] of [
        [`/watches/${watchId}/runs`, { kind: "chat", prompt: "Go on" }],
        ["/runs", { watchId, kind: "chat", prompt: "Go on" }],
      ] as const) {
        const res = await call("POST", path, body);
        expect(res.status).toBe(400);
        expect(res.body.issues.map((i: { path: string }) => i.path)).toEqual(["kind"]);
      }
    }
  });

  it("returns 400 on kind for another kind in a chat, also after a link, on both routes", async () => {
    const { call, client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-7", status: "Todo" })]);
    const { watch, run } = await client.watches.create({ prompt: "Write an ADR" });
    await client.runs.update(run.id, { status: "done" });
    const refused = async () => {
      for (const kind of ["scoping", "implementation", "handoff", "merge"]) {
        for (const [path, body] of [
          [`/watches/${watch.id}/runs`, { kind, prompt: "Go on" }],
          ["/runs", { watchId: watch.id, kind, prompt: "Go on" }],
        ] as const) {
          const res = await call("POST", path, body);
          expect(res.status).toBe(400);
          expect(res.body.issues.map((i: { path: string }) => i.path)).toEqual(["kind"]);
        }
      }
    };
    await refused();
    await client.watches.link(watch.id, { issue: "WT-7" });
    await refused();
    expect(await client.runs.create({ watchId: watch.id, kind: "chat" })).toMatchObject({ kind: "chat", issue: "WT-7" });
  });

  it("keeps a chat with a link the open chat", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-7" })]);
    const { watch } = await client.watches.create({ prompt: "Find the issue" });
    expect(await client.watches.link(watch.id, { issue: "WT-7" })).toMatchObject({ id: watch.id, issue: "WT-7" });
    expect(await errorOf(client.watches.create({ prompt: "Another" }))).toMatchObject({
      status: 409,
      body: { error: `chat ${watch.id} is not done: mark it done first` },
    });
  });

  it("returns 409 that names the open chat on reopen of a done chat, and reopens once that chat is done", async () => {
    const { client } = await setup();
    const first = await client.watches.create({ prompt: "Write an ADR" });
    await client.runs.update(first.run.id, { status: "done" });
    await client.watches.done(first.watch.id);
    const second = await client.watches.create({ prompt: "Commit" });

    expect(await errorOf(client.watches.reopen(first.watch.id))).toMatchObject({
      status: 409,
      body: { error: `chat ${second.watch.id} is not done: mark it done first` },
    });
    await client.runs.update(second.run.id, { status: "done" });
    await client.watches.done(second.watch.id);
    expect((await client.watches.reopen(first.watch.id)).doneAt).toBeNull();
    // An open chat stays as it is on reopen.
    expect((await client.watches.reopen(first.watch.id)).doneAt).toBeNull();
  });

  it("keeps an open watch without an issue and with only scoping runs from before chats: it is not a chat", async () => {
    const { client, db } = await setup();
    const legacy = await scopingWatchWithoutIssue(client, db);
    // It does not block a chat.
    const chat = await client.watches.create({ prompt: "Write an ADR" });
    expect(chat.run.kind).toBe("chat");
    // It takes scoping runs as before.
    await client.runs.update(legacy.run.id, { status: "done" });
    expect(await client.runs.create({ watchId: legacy.watch.id, kind: "scoping", prompt: "Go on" })).toMatchObject({
      kind: "scoping",
      issue: null,
    });
    // It reopens while a chat is open.
    await client.runs.update((await client.watches.get(legacy.watch.id)).runs.at(-1)!.id, { status: "done" });
    await client.watches.done(legacy.watch.id);
    expect((await client.watches.reopen(legacy.watch.id)).doneAt).toBeNull();
  });

  it("marks a chat done while a message waits, and the message waits again after Resume", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "Scope the asks" });
    await client.runs.update(run.id, { status: "failed", error: "claim failed" });
    await client.watches.addMessage(watch.id, { text: "Any blind spots?" });
    expect((await client.watches.get(watch.id)).messageWaits).toBe(true);
    expect((await client.watches.done(watch.id)).doneAt).not.toBeNull();
    await client.watches.reopen(watch.id);
    expect((await client.watches.get(watch.id)).messageWaits).toBe(true);
  });

  it("marks a chat done while a chat-reply wakeup waits, and closes the wakeup", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "Scope the asks" });
    await client.runs.update(run.id, { status: "done", sdkSessionId: "sdk-1" });
    const message = await client.watches.addMessage(watch.id, { text: "One more thing." });
    expect(await client.wakeups.pending()).toMatchObject([{ reason: "chat-reply", runId: run.id, refId: message.id }]);
    expect((await client.watches.done(watch.id)).doneAt).not.toBeNull();
    expect(await client.wakeups.pending()).toEqual([]);

    // After Resume, the next message gives both messages to the agent.
    await client.watches.reopen(watch.id);
    expect((await client.watches.get(watch.id)).messageWaits).toBe(true);
    const next = await client.watches.addMessage(watch.id, { text: "And this." });
    expect((await client.wakeups.pending()).map((w) => w.refId)).toEqual([message.id, next.id]);
  });

  it("marks a chat done while an answer waits, and closes the wakeup", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "Scope the asks" });
    await client.runs.update(run.id, { status: "running", sdkSessionId: "sdk-1" });
    const question = await client.questions.create(questionInput(run.id));
    await client.questions.answer(question.id, { optionKey: "a", text: null });
    await client.runs.update(run.id, { status: "done" });
    expect((await client.watches.get(watch.id)).answerWaits).toBe(true);
    expect((await client.watches.done(watch.id)).doneAt).not.toBeNull();
    expect(await client.wakeups.pending()).toEqual([]);
  });

  it("blocks Mark done of a chat on an active run and an open question", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "Scope the asks" });
    await client.runs.update(run.id, { status: "running", sdkSessionId: "sdk-1" });
    await client.watches.addMessage(watch.id, { text: "Wait." });
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({ status: 409 });
    await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "done" });
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({
      status: 409,
      body: { error: "a run of the watch has an open question" },
    });
    // A refused Mark done closes no wakeup.
    expect((await client.wakeups.pending()).map((w) => w.reason)).toEqual(["chat-reply"]);
  });

  it("ends a chat on the merge of its PR while a message waits, and closes the wakeup", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "Scope the asks" });
    await client.runs.update(run.id, { status: "done", sdkSessionId: "sdk-1" });
    const pr = "https://github.com/buzdyk/watchtower/pull/7";
    await client.watches.setPr(watch.id, { prUrl: pr });
    await client.watches.addMessage(watch.id, { text: "One more thing." });
    const merged = await client.watches.merged(watch.id, { prUrl: pr, mergedAt: "2026-10-28T09:00:00.000Z" });
    expect(merged).toMatchObject({ blocked: null, watch: { doneAt: expect.any(String) } });
    expect(await client.wakeups.pending()).toEqual([]);
  });
});
