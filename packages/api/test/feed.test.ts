import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  type Client,
  createClient,
  drainedError,
  EXTRACTION_QUESTION,
  type FeedEvent,
  FEED_PAGE_MAX,
  ISSUE_LEFT_TEAM,
  STOPPED_BY_USER,
  WRITER_HEADERS,
} from "@watchtower/contract";
import { chats, extractions, messages, questions, releases, runs, watches } from "../src/db/schema.ts";
import { addUserMessage } from "../src/routes/messages.ts";
import { agentRun, decisionInput, issueInput, questionInput, setup, startChecks, TOKEN, prefixTeam } from "./helpers.ts";

// The ID of the event of GET /feed that asks a question that the agent did not decide.
const questionAskedEventId = (questionId: string) => `question:${questionId}-asked`;

const SHA = "a".repeat(40);
const RUNNER = randomUUID();
const PR = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;
const extraction = { title: "Retry the Linear sync", body: "It stops after one error.", team: "WT" } as const;

// All the events of the feed in one page.
async function all(client: Client, actor?: "user" | "agent" | "watchtower"): Promise<FeedEvent[]> {
  const page = await client.feed({ limit: FEED_PAGE_MAX, actor });
  expect(page.next).toBeNull();
  return page.events;
}

const byId = (events: FeedEvent[], id: string) => events.find((e) => e.id === id);

// All the events of the feed, page by page with the cursor, at most limit in a page.
async function paged(client: Client, limit: number, actor?: "user" | "agent" | "watchtower"): Promise<FeedEvent[]> {
  const events: FeedEvent[] = [];
  let before: string | undefined;
  for (let i = 0; i < 100; i++) {
    const page = await client.feed({ limit, before, actor });
    expect(page.events.length).toBeLessThanOrEqual(limit);
    events.push(...page.events);
    if (page.next === null) return events;
    before = page.next;
  }
  throw new Error("the feed has more than 100 pages");
}

// A run on the issue that the runner claimed: running, with its claimedAt.
async function claimedRun(client: Client, issue: string) {
  await client.watches.create({ issue }, { team: prefixTeam(issue) });
  return (await client.runs.claim({ team: "WT" }))!;
}

// The startedBy of the watch.
const startedBy = async (client: Client, watchId: string) => (await client.watches.get(watchId)).startedBy;

describe("watches.started_by", () => {
  it("the user starts a watch, a chat or an ops action on the web app: user", async () => {
    const { client, db } = await setup();
    const watch = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const chat = await client.chats.start({ prompt: "Look into the logs" });
    const ops = await client.ops.start({ action: "pull", team: "WT" });
    expect(watch.watch.startedBy).toBe("user");
    expect(chat.chat.startedBy).toBe("user");
    expect(await startedBy(client, ops.run.watchId!)).toBe("user");
  });

  it("the user starts dev on a suggestion (POST /watches) or on an extraction (the link after Dev): user", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-5", status: "Todo" })]);
    const suggestion = await client.watches.create({ issue: "WT-5", kind: "dev" }, { team: "WT" });
    expect(suggestion.watch.startedBy).toBe("user");

    const run = await agentRun(client, "WT-1");
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(e.id, { then: "dev" });
    const linked = await client.extractions.link(e.id, { issue: "WT-200" });
    expect(await startedBy(client, linked.startedWatchId!)).toBe("user");
  });

  it("the user starts a watch with Scope on a sighting: user, and the start is not in the feed of watchtower", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    await client.issues.upsert([issueInput({ key: "WT-2", status: "Backlog", updatedAt: new Date(Date.now() + 60_000).toISOString() })]);
    const [sighting] = await client.sightings.list({ status: "open" });
    const decided = await client.sightings.decide(sighting!.id, { action: "scope", message: null });
    expect(await startedBy(client, decided.watchId!)).toBe("user");
    const id = `watch:${decided.watchId}-started`;
    expect(byId(await all(client, "user"), id)).toMatchObject({ actor: "user", via: null, kind: "watch-started" });
    expect(byId(await all(client, "watchtower"), id)).toBeUndefined();
  });

  it("Jev or the runner starts a watch (POST /watches with startedBy, a release check): watchtower", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-2", status: "Todo" })]);
    const runner = await client.watches.create({ issue: "WT-2", kind: "dev", startedBy: "watchtower" }, { team: "WT" });
    expect(runner.watch.startedBy).toBe("watchtower");

    const source = await agentRun(client, "WT-1");
    await client.watches.setPr(source.watchId!, { prUrl: PR(7) });
    await client.checks.record({ runId: source.id, title: "The page loads", body: "GET / gives 200." });
    const { run } = await client.ops.start({ action: "release", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await startChecks(client, await client.releases.finish(run.id, { status: "done", sha: SHA, failedStep: null, prs: [{ number: 7, title: "PR 7", url: PR(7) }] }));
    const check = (await client.runs.list()).find((r) => r.kind === "check")!;
    expect(await startedBy(client, check.watchId!)).toBe("watchtower");
  });

  it("an agent tool starts a watch: agent", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1", startedBy: "agent" }, { team: "WT" });
    expect(watch.startedBy).toBe("agent");
  });

  it("a watch from before the migration has null, and its start has no actor", async () => {
    const { client, db } = await setup();
    const id = randomUUID();
    await db.insert(watches).values({ id, issue: null, team: "WT", createdAt: new Date().toISOString() });
    expect(await startedBy(client, id)).toBeNull();
    expect(byId(await all(client), `watch:${id}-started`)).toMatchObject({ actor: null, kind: "watch-started" });
    expect(byId(await all(client, "user"), `watch:${id}-started`)).toBeUndefined();
  });

  it("refuses an actor that is not user, agent or watchtower", async () => {
    const { call } = await setup();
    expect((await call("POST", "/watches?team=WT", { issue: "WT-1", startedBy: "jev" })).status).toBe(400);
  });
});

describe("GET /feed", () => {
  it("run done: one event, not two, with the run kind, the summary and the duration from claimedAt", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1", title: "Sync the issues" })]);
    const run = await agentRun(client, "WT-1");
    await client.runs.update(run.id, { status: "done" });
    await db
      .update(runs)
      .set({ summary: "All good.", claimedAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:03:00.000Z", statusAt: "2026-11-01T10:03:00.000Z" })
      .where(eq(runs.id, run.id));
    const events = (await all(client)).filter((e) => e.id.startsWith(`run:${run.id}`));
    expect(events).toEqual([
      {
        id: `run:${run.id}-done`,
        at: "2026-11-01T10:03:00.000Z",
        actor: "agent",
        via: null,
        kind: "run-done",
        watchId: run.watchId,
        chatId: null,
        watchTitle: "Sync the issues",
        issue: "WT-1",
        text: "Scoping run done in 3 min.",
        detail: "All good.",
        prUrl: null,
        waiting: false,
      },
    ]);
  });

  it("run failed: one event, with the error", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    await db
      .update(runs)
      .set({ status: "failed", error: "The agent crashed.", claimedAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:20.000Z", statusAt: "2026-11-01T10:00:20.000Z" })
      .where(eq(runs.id, run.id));
    const events = (await all(client)).filter((e) => e.id.startsWith(`run:${run.id}`));
    expect(events).toEqual([
      expect.objectContaining({ kind: "run-failed", actor: "agent", text: "Scoping run failed in 20 s.", detail: "The agent crashed." }),
    ]);
  });

  it("run done after a resume with no chatBefore: no duration, as claimedAt is the time of the first turn. A run with no resume keeps it", async () => {
    const { client, db } = await setup();
    const { chat } = await client.chats.start({ prompt: "Look into the logs" });
    const run = (await client.runs.claim({ runner: RUNNER, team: "WT", chat: true }))!;
    await client.runs.update(run.id, { status: "done", sdkSessionId: "sdk-1", runner: RUNNER });
    // The user writes in the chat, and the run resumes with no chatBefore: the change to running with the wakeup, the
    // ack, then the end of the turn.
    await client.chats.send(chat.id, { text: "One more thing." });
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    expect(wakeup).toMatchObject({ reason: "chat-reply", runId: run.id });
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup!.id, runner: RUNNER });
    await client.wakeups.ack(wakeup!.id);
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    // The resume comes days after the claim: a duration from claimedAt would count the days between the turns.
    await db.update(runs).set({ claimedAt: "2026-11-01T10:00:00.000Z" }).where(eq(runs.id, run.id));
    // The event names the chat, with the first line of its prompt as the title.
    expect(byId(await all(client), `run:${run.id}-done`)).toMatchObject({
      kind: "run-done",
      text: "Chat run done.",
      watchId: null,
      chatId: chat.id,
      watchTitle: "Look into the logs",
      issue: null,
    });
    expect(byId(await all(client), `message:${(await client.chats.messages(chat.id))[0]!.id}-message`)).toMatchObject({ chatId: chat.id });

    const other = await claimedRun(client, "WT-1");
    await client.runs.update(other.id, { status: "done" });
    await db
      .update(runs)
      .set({ claimedAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:03:00.000Z", statusAt: "2026-11-01T10:03:00.000Z" })
      .where(eq(runs.id, other.id));
    expect(byId(await all(client), `run:${other.id}-done`)).toMatchObject({ text: "Scoping run done in 3 min." });
  });

  it("a chat turn on a done run that ends done again: the event stays at the first end, with the duration of the first turn", async () => {
    const { client, db } = await setup();
    const { chat } = await client.chats.start({ prompt: "Look into the logs" });
    const run = (await client.runs.claim({ runner: RUNNER, team: "WT", chat: true }))!;
    await client.runs.update(run.id, { status: "done", sdkSessionId: "sdk-1", runner: RUNNER });
    // The first turn: claimed at 10:00, done at 10:03.
    await db
      .update(runs)
      .set({ claimedAt: "2026-11-01T10:00:00.000Z", statusAt: "2026-11-01T10:03:00.000Z", updatedAt: "2026-11-01T10:03:00.000Z" })
      .where(eq(runs.id, run.id));
    // The user writes in the chat, and the runner starts the chat turn as poll does: the change to running with the
    // wakeup and chatBefore, the ack, then the end of the turn in the status of chatBefore.
    await client.chats.send(chat.id, { text: "One more thing." });
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    expect(wakeup).toMatchObject({ reason: "chat-reply", runId: run.id });
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup!.id, runner: RUNNER, chatBefore: { status: "done", error: null } });
    await client.wakeups.ack(wakeup!.id);
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    // The end of the chat turn sets statusAt back to the first end. updatedAt is the time of the end of the chat turn.
    const ended = await client.runs.get(run.id);
    expect(ended).toMatchObject({ status: "done", statusAt: "2026-11-01T10:03:00.000Z" });
    expect(ended.updatedAt > "2026-11-01T10:03:00.000Z").toBe(true);
    expect(byId(await all(client), `run:${run.id}-done`)).toMatchObject({
      kind: "run-done",
      at: "2026-11-01T10:03:00.000Z",
      text: "Chat run done in 3 min.",
      chatId: chat.id,
    });
  });

  it("run done after a drained resume: no duration, as claimedAt is the time of the first turn", async () => {
    const { client, db } = await setup();
    await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const run = (await client.runs.claim({ runner: RUNNER, team: "WT" }))!;
    await client.runs.interrupt(run.id, drainedError("Next: open the PR."), { drained: true, runner: RUNNER });
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    expect(wakeup).toMatchObject({ reason: "drained", runId: run.id });
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup!.id, runner: RUNNER });
    await client.wakeups.ack(wakeup!.id);
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    await db.update(runs).set({ claimedAt: "2026-11-01T10:00:00.000Z" }).where(eq(runs.id, run.id));
    expect(byId(await all(client), `run:${run.id}-done`)).toMatchObject({ kind: "run-done", text: "Scoping run done." });
  });

  it("a write of the cwd to a done run moves neither the run-done event nor its duration", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    await client.runs.update(run.id, { status: "done" });
    // The run ended at 10:03. A later write that keeps the status moved updatedAt to 10:30.
    await db
      .update(runs)
      .set({ claimedAt: "2026-11-01T10:00:00.000Z", statusAt: "2026-11-01T10:03:00.000Z", updatedAt: "2026-11-01T10:30:00.000Z" })
      .where(eq(runs.id, run.id));
    const before = byId(await all(client), `run:${run.id}-done`);
    expect(before).toMatchObject({ at: "2026-11-01T10:03:00.000Z", text: "Scoping run done in 3 min." });
    // The stack sweep clears the cwd of an old ended run.
    await client.runs.update(run.id, { cwd: null });
    expect(byId(await all(client), `run:${run.id}-done`)).toMatchObject({ at: before!.at, text: before!.text });
  });

  it("run stopped by the user: actor user, so the user filter gives it and the agent filter does not", async () => {
    const { client } = await setup();
    const run = await claimedRun(client, "WT-1");
    // As the run card does.
    await client.runs.stop(run.id);
    const id = `run:${run.id}-failed`;
    expect(byId(await all(client), id)).toMatchObject({ actor: "user", kind: "run-failed", detail: STOPPED_BY_USER });
    expect(byId(await all(client, "user"), id)).toBeDefined();
    expect(byId(await all(client, "agent"), id)).toBeUndefined();
  });

  it("run started: only while the run is running, with the run kind", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-2", status: "Todo" })]);
    const run = await claimedRun(client, "WT-1");
    const { run: queued } = await client.watches.create({ issue: "WT-2", kind: "dev" }, { team: "WT" });
    const events = await all(client);
    expect(byId(events, `run:${run.id}-started`)).toMatchObject({ actor: "agent", kind: "run-started", text: "Scoping run started.", at: run.claimedAt });
    expect(byId(events, `run:${queued.id}-started`)).toBeUndefined();
    await client.runs.update(run.id, { status: "waiting" });
    expect(byId(await all(client), `run:${run.id}-started`)).toBeUndefined();
  });

  it("watch started: the actor of startedBy, the run kind or the ops action, and the title of the watch", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-2", title: "Add the feed", status: "Todo" })]);
    const dev = await client.watches.create({ issue: "WT-2", kind: "dev", startedBy: "watchtower" }, { team: "WT" });
    const scoping = await client.watches.create({ issue: "WT-3", prompt: "\nLook into the logs\nThey are big." }, { team: "WT" });
    const ops = await client.ops.start({ action: "release", team: "WT" });
    const events = await all(client);
    expect(byId(events, `watch:${dev.watch.id}-started`)).toMatchObject({
      actor: "watchtower",
      kind: "watch-started",
      text: "Started a dev run.",
      issue: "WT-2",
      watchTitle: "Add the feed",
      at: dev.watch.createdAt,
    });
    // An issue that is not in the store has no title: the watch takes the first line of the prompt.
    expect(byId(events, `watch:${scoping.watch.id}-started`)).toMatchObject({ actor: "user", text: "Started a scoping run.", watchTitle: "Look into the logs" });
    expect(byId(events, `watch:${ops.run.watchId}-started`)).toMatchObject({ actor: "user", text: "Started the ops action release.", watchTitle: "Ops: release" });
  });

  it("chat started and closed: the actor of startedBy, then the user. Open removes the closed event", async () => {
    const { client, db } = await setup();
    const { chat, run } = await client.chats.start({ prompt: "\nLook into the logs\nThey are big." });
    const started = { kind: "chat-started", actor: "user", text: "Started the chat.", watchId: null, chatId: chat.id, issue: null };
    expect(byId(await all(client), `chat:${chat.id}-started`)).toMatchObject({ ...started, watchTitle: "Look into the logs", at: chat.createdAt });
    expect(byId(await all(client), `chat:${chat.id}-closed`)).toBeUndefined();

    // Close refuses while the chat run is queued: the runner claims it and ends the turn first.
    await client.runs.claim({ runner: RUNNER, team: "WT" });
    await client.runs.update(run.id, { status: "done", sdkSessionId: "sdk-1", runner: RUNNER });
    const closed = await client.chats.close(chat.id);
    const events = await all(client);
    expect(byId(events, `chat:${chat.id}-closed`)).toMatchObject({
      kind: "chat-closed",
      actor: "user",
      text: "Closed the chat.",
      watchId: null,
      chatId: chat.id,
      watchTitle: "Look into the logs",
      at: closed.closedAt,
    });
    expect(byId(events, `chat:${chat.id}-started`)).toMatchObject(started);
    expect(byId(await all(client, "user"), `chat:${chat.id}-closed`)).toBeDefined();

    await client.chats.open(chat.id);
    expect(byId(await all(client), `chat:${chat.id}-closed`)).toBeUndefined();
    // A chat that moved from a watch with no startedBy has no actor.
    await db.update(chats).set({ startedBy: null }).where(eq(chats.id, chat.id));
    expect(byId(await all(client), `chat:${chat.id}-started`)).toMatchObject({ actor: null });
  });

  it("PR opened: the agent, with the PR link", async () => {
    const { client } = await setup();
    const run = await agentRun(client, "WT-1");
    const watch = await client.watches.setPr(run.watchId!, { prUrl: PR(7), openedAt: "2026-11-01T10:00:00.000Z" });
    expect(byId(await all(client), `watch:${watch.id}-pr`)).toMatchObject({
      actor: "agent",
      kind: "pr-opened",
      at: "2026-11-01T10:00:00.000Z",
      text: "Opened a pull request.",
      prUrl: PR(7),
    });
  });

  it("watch done: the user with Mark done, watchtower when the merge closed it", async () => {
    const { client } = await setup();
    const marked = await agentRun(client, "WT-1");
    await client.runs.update(marked.id, { status: "done" });
    const done = await client.watches.done(marked.watchId!);
    const merged = await agentRun(client, "WT-2");
    await client.watches.setPr(merged.watchId!, { prUrl: PR(8) });
    await client.runs.update(merged.id, { status: "done" });
    const result = await client.watches.merged(merged.watchId!, { prUrl: PR(8), mergedAt: new Date().toISOString() });
    expect(result.watch.mergeDoneAt).toBe(result.watch.doneAt);
    const events = await all(client);
    expect(byId(events, `watch:${marked.watchId}-done`)).toMatchObject({ actor: "user", kind: "watch-done", text: "Mark done.", at: done.doneAt });
    expect(byId(events, `watch:${merged.watchId}-done`)).toMatchObject({ actor: "watchtower", text: "Closed on merge.", prUrl: PR(8) });
  });

  it("watch done: the merge and the end of a run come before done_by watchtower, which is Closed with no work left.", async () => {
    const { client, db } = await setup();
    const merged = await agentRun(client, "WT-1");
    await client.watches.setPr(merged.watchId!, { prUrl: PR(8) });
    await client.runs.update(merged.id, { status: "done" });
    await client.watches.merged(merged.watchId!, { prUrl: PR(8), mergedAt: new Date().toISOString() });
    const other = await agentRun(client, "WT-2");
    await client.runs.update(other.id, { status: "done" });
    await client.watches.done(other.watchId!);
    await db.update(watches).set({ doneBy: "watchtower", doneVia: null }).where(eq(watches.id, merged.watchId!));
    await db.update(watches).set({ doneBy: "watchtower", doneVia: null }).where(eq(watches.id, other.watchId!));
    // The end of an ops run closes its watch with the doneBy watchtower.
    const { run: ops } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(ops.id, { status: "done" });
    const events = await all(client);
    expect(byId(events, `watch:${ops.watchId}-done`)).toMatchObject({ actor: "watchtower", via: null, text: "Closed at the end of the run." });
    expect(byId(events, `watch:${merged.watchId}-done`)).toMatchObject({ actor: "watchtower", via: null, text: "Closed on merge." });
    expect(byId(events, `watch:${other.watchId}-done`)).toMatchObject({ actor: "watchtower", via: null, text: "Closed with no work left." });
  });

  it("the issue leaves its team: the stop of a busy run and the end of the open watch are watchtower, with no via", async () => {
    const { client } = await setup();
    const run = await agentRun(client, "WT-1");
    await client.issues.remove(["WT-1"], { team: "WT" });
    const events = await all(client);
    expect(byId(events, `run:${run.id}-failed`)).toMatchObject({
      actor: "watchtower",
      via: null,
      kind: "run-failed",
      text: expect.stringMatching(/^Scoping run failed( in .+)?\.$/),
      detail: ISSUE_LEFT_TEAM,
    });
    expect(byId(events, `watch:${run.watchId}-done`)).toMatchObject({
      actor: "watchtower",
      via: null,
      kind: "watch-done",
      text: "Closed: the issue left its team.",
    });
    const mine = await all(client, "user");
    expect(byId(mine, `run:${run.id}-failed`)).toBeUndefined();
    expect(byId(mine, `watch:${run.watchId}-done`)).toBeUndefined();
  });

  it("the issue leaves its team after a Mark done and a reopen of the user: watchtower; after a Mark done with no reopen: the Mark done stays", async () => {
    const { client } = await setup();
    const reopened = await agentRun(client, "WT-1");
    await client.issues.upsert([issueInput({ key: "WT-2" })]);
    const marked = await agentRun(client, "WT-2");
    for (const run of [reopened, marked]) {
      await client.runs.update(run.id, { status: "done" });
      await client.watches.done(run.watchId!);
    }
    await client.watches.reopen(reopened.watchId!);
    await client.issues.remove(["WT-1", "WT-2"], { team: "WT" });
    const events = await all(client);
    expect(byId(events, `watch:${reopened.watchId}-done`)).toMatchObject({ actor: "watchtower", via: null, text: "Closed: the issue left its team." });
    expect(byId(events, `watch:${marked.watchId}-done`)).toMatchObject({ actor: "user", via: null, text: "Mark done." });
  });

  // The backfill of 20261115023315_watch_done_reason on an end of the code before it: stopped_by, done_by and
  // done_reason null. The test runs the statements after the ALTER TABLE on a store with the column.
  describe("the backfill of the ends of an issue that left its team", () => {
    const backfill = readFileSync(new URL("../migrations/20261115023315_watch_done_reason.sql", import.meta.url), "utf8")
      .split("--> statement-breakpoint")
      .slice(1);
    const asBefore = async (db: Awaited<ReturnType<typeof setup>>["db"], watchId: string) => {
      await db.update(runs).set({ stoppedBy: null, stoppedVia: null }).where(eq(runs.watchId, watchId));
      await db.update(watches).set({ doneBy: null, doneVia: null, doneReason: null }).where(eq(watches.id, watchId));
    };

    it("an end that stopped a busy run: the stop and the watch-done become watchtower", async () => {
      const { client, db } = await setup();
      const run = await agentRun(client, "WT-1");
      await client.issues.remove(["WT-1"], { team: "WT" });
      await asBefore(db, run.watchId!);
      expect(byId(await all(client), `watch:${run.watchId}-done`)).toMatchObject({ actor: "user", text: "Mark done." });
      for (const statement of backfill) await db.execute(sql.raw(statement));
      const events = await all(client);
      expect(byId(events, `run:${run.id}-failed`)).toMatchObject({ actor: "watchtower", via: null, detail: ISSUE_LEFT_TEAM });
      expect(byId(events, `watch:${run.watchId}-done`)).toMatchObject({ actor: "watchtower", via: null, text: "Closed: the issue left its team." });
      const [row] = await db.select({ doneBy: watches.doneBy, doneReason: watches.doneReason }).from(watches).where(eq(watches.id, run.watchId!));
      expect(row).toEqual({ doneBy: "watchtower", doneReason: "left-team" });
    });

    it("an end that stopped a busy run, then a later write to the run (the cwd clear): the watch-done becomes watchtower", async () => {
      const { client, db } = await setup();
      const run = await agentRun(client, "WT-1");
      await client.runs.update(run.id, { cwd: "/r/.worktrees/x" });
      await client.issues.remove(["WT-1"], { team: "WT" });
      await asBefore(db, run.watchId!);
      // The runner clears the cwd of a run whose worktree is gone (clearCwds): updated_at moves past done_at.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await client.runs.update(run.id, { cwd: null });
      for (const statement of backfill) await db.execute(sql.raw(statement));
      const [row] = await db.select({ doneBy: watches.doneBy, doneReason: watches.doneReason }).from(watches).where(eq(watches.id, run.watchId!));
      expect(row).toEqual({ doneBy: "watchtower", doneReason: "left-team" });
      expect(byId(await all(client), `watch:${run.watchId}-done`)).toMatchObject({ actor: "watchtower", via: null, text: "Closed: the issue left its team." });
    });

    it("an end with no busy run, a stop of the user, and a Mark done more than a minute after the stop: each watch-done and the stop of the user keep the actor user", async () => {
      const { client, db } = await setup();
      // The issue leaves its team after the end of the run: no run stops.
      const idle = await agentRun(client, "WT-1");
      await client.runs.update(idle.id, { status: "done" });
      await client.issues.remove(["WT-1"], { team: "WT" });
      await asBefore(db, idle.watchId!);
      // A stop of the user and its Mark done from before stopped_by and done_by.
      await client.issues.upsert([issueInput({ key: "WT-2" })]);
      const stopped = await agentRun(client, "WT-2");
      await client.runs.stop(stopped.id);
      await client.watches.done(stopped.watchId!);
      await asBefore(db, stopped.watchId!);
      // A run that the issue stopped, then a Mark done of the watch two minutes later (old data).
      await client.issues.upsert([issueInput({ key: "WT-3" })]);
      const late = await agentRun(client, "WT-3");
      await client.issues.remove(["WT-3"], { team: "WT" });
      await asBefore(db, late.watchId!);
      const [failed] = await db.select({ stoppedAt: runs.stoppedAt }).from(runs).where(eq(runs.id, late.id));
      const doneAt = new Date(Date.parse(failed!.stoppedAt!) + 2 * 60_000).toISOString();
      await db.update(watches).set({ doneAt }).where(eq(watches.id, late.watchId!));
      for (const statement of backfill) await db.execute(sql.raw(statement));
      const events = await all(client);
      expect(byId(events, `watch:${idle.watchId}-done`)).toMatchObject({ actor: "user", via: null, text: "Mark done." });
      expect(byId(events, `run:${stopped.id}-failed`)).toMatchObject({ actor: "user", via: null, detail: STOPPED_BY_USER });
      expect(byId(events, `watch:${stopped.watchId}-done`)).toMatchObject({ actor: "user", via: null, text: "Mark done." });
      expect(byId(events, `run:${late.id}-failed`)).toMatchObject({ actor: "watchtower", via: null, detail: ISSUE_LEFT_TEAM });
      expect(byId(events, `watch:${late.watchId}-done`)).toMatchObject({ actor: "user", via: null, text: "Mark done." });
    });
  });

  it("watch done: watchtower when the end of its ops run closed it", async () => {
    const { client } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    expect(byId(await all(client), `watch:${run.watchId}-done`)).toMatchObject({ actor: "watchtower", text: "Closed at the end of the run." });
  });

  it("watch done: a later write of the cwd to the ended ops run keeps the watch-done watchtower", async () => {
    const { client } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(run.id, { cwd: "/r/.worktrees/x" });
    await client.runs.update(run.id, { status: "done" });
    // The runner clears the cwd of a run whose worktree is gone (clearCwds): updated_at moves past done_at.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await client.runs.update(run.id, { cwd: null });
    expect(byId(await all(client), `watch:${run.watchId}-done`)).toMatchObject({ actor: "watchtower", text: "Closed at the end of the run." });
  });

  // A chat turn of the ended ops run that ends in its chatBefore status sets statusAt back to the first end, and a
  // later write moves updatedAt: the close of the reopened watch matches neither. The feed reads done_reason (WT-896).
  it("watch done: an ops run that ends a chat turn in its chatBefore status closes the reopened watch, and a later write keeps how run", async () => {
    const { client, db } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ runner: RUNNER, kind: "ops", team: "WT" });
    await client.runs.update(run.id, { status: "done", sdkSessionId: "sdk-1", runner: RUNNER });
    const first = await client.runs.get(run.id);
    expect((await client.watches.get(run.watchId!)).doneAt).toBe(first.statusAt);
    await client.watches.reopen(run.watchId!);
    await new Promise((resolve) => setTimeout(resolve, 5));
    // The route refuses a message to an ops watch (WT-563): the store writes it.
    await addUserMessage(db, { watchId: run.watchId!, chatId: null }, "Also pull the tags.", { actor: "user", via: null });
    const [wakeup] = await client.wakeups.pending({ kind: "ops", team: "WT" });
    expect(wakeup).toMatchObject({ reason: "chat-reply", runId: run.id });
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup!.id, runner: RUNNER, chatBefore: { status: "done", error: null } });
    await client.wakeups.ack(wakeup!.id);
    const ended = await client.runs.update(run.id, { status: "done", runner: RUNNER });
    expect(ended.statusAt).toBe(first.statusAt);
    const { doneAt } = await client.watches.get(run.watchId!);
    expect(doneAt).not.toBeNull();
    expect(doneAt).not.toBe(ended.statusAt);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const moved = await client.runs.update(run.id, { cwd: null });
    expect([moved.updatedAt, moved.statusAt]).not.toContain(doneAt);
    expect(byId(await all(client), `watch:${run.watchId}-done`)).toMatchObject({ actor: "watchtower", via: null, at: doneAt, text: "Closed at the end of the run." });
  });

  // The backfill of 20261115090319_watch_done_reason_run_end on a close of the code before it: done_reason null.
  describe("the backfill of the closes by the end of an ops run or a check run", () => {
    const backfill = readFileSync(new URL("../migrations/20261115090319_watch_done_reason_run_end.sql", import.meta.url), "utf8");
    const reasonOf = async (db: Awaited<ReturnType<typeof setup>>["db"], watchId: string) =>
      (await db.select({ doneReason: watches.doneReason }).from(watches).where(eq(watches.id, watchId)))[0]!.doneReason;

    it("a close that matched by time gets run-end, and a Mark done of an ops watch keeps a null reason", async () => {
      const { client, db } = await setup();
      const { run: closed } = await client.ops.start({ action: "pull", team: "WT" });
      await client.runs.claim({ kind: "ops", team: "WT" });
      await client.runs.update(closed.id, { status: "done" });
      // An ops run that ends with a pending message keeps its watch open. The user marks it done later.
      const { run: marked } = await client.ops.start({ action: "pull", team: "WT" });
      await client.runs.claim({ kind: "ops", team: "WT" });
      await client.runs.update(marked.id, { sdkSessionId: "s1" });
      await addUserMessage(db, { watchId: marked.watchId!, chatId: null }, "Also pull the tags.", { actor: "user", via: null });
      await client.runs.update(marked.id, { status: "done" });
      expect((await client.watches.get(marked.watchId!)).doneAt).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 5));
      await db.update(watches).set({ doneAt: new Date().toISOString() }).where(eq(watches.id, marked.watchId!));
      await db.update(watches).set({ doneReason: null }).where(eq(watches.id, closed.watchId!));
      await db.execute(sql.raw(backfill));
      expect(await reasonOf(db, closed.watchId!)).toBe("run-end");
      expect(await reasonOf(db, marked.watchId!)).toBeNull();
      const events = await all(client);
      expect(byId(events, `watch:${closed.watchId}-done`)).toMatchObject({ actor: "watchtower", text: "Closed at the end of the run." });
      expect(byId(events, `watch:${marked.watchId}-done`)).toMatchObject({ actor: "user", text: "Mark done." });
    });

    // An ops watch that the end of its run closed. The backfill sees it as the code before it wrote it: done_reason null.
    const closedOps = async (client: Awaited<ReturnType<typeof setup>>["client"]) => {
      const { run } = await client.ops.start({ action: "pull", team: "WT" });
      await client.runs.claim({ kind: "ops", team: "WT" });
      const ended = await client.runs.update(run.id, { status: "done" });
      expect((await client.watches.get(run.watchId!)).doneAt).toBe(ended.statusAt);
      return { run, doneAt: ended.statusAt };
    };

    it("a close whose run a later write moved gets run-end by the statusAt of the run", async () => {
      const { client, db } = await setup();
      const { run, doneAt } = await closedOps(client);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const moved = await client.runs.update(run.id, { cwd: null });
      expect(moved.updatedAt).not.toBe(doneAt);
      expect(moved.statusAt).toBe(doneAt);
      await db.update(watches).set({ doneReason: null }).where(eq(watches.id, run.watchId!));
      await db.execute(sql.raw(backfill));
      expect(await reasonOf(db, run.watchId!)).toBe("run-end");
    });

    // A chat turn that ends in its chatBefore status sets statusAt back to the first end: only updated_at is the done_at.
    it("a close whose run ended a chat turn in its chatBefore status gets run-end by the updatedAt of the run", async () => {
      const { client, db } = await setup();
      const { run } = await client.ops.start({ action: "pull", team: "WT" });
      await client.runs.claim({ runner: RUNNER, kind: "ops", team: "WT" });
      await client.runs.update(run.id, { status: "done", sdkSessionId: "sdk-1", runner: RUNNER });
      await client.watches.reopen(run.watchId!);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await addUserMessage(db, { watchId: run.watchId!, chatId: null }, "Also pull the tags.", { actor: "user", via: null });
      const [wakeup] = await client.wakeups.pending({ kind: "ops", team: "WT" });
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup!.id, runner: RUNNER, chatBefore: { status: "done", error: null } });
      await client.wakeups.ack(wakeup!.id);
      const ended = await client.runs.update(run.id, { status: "done", runner: RUNNER });
      const { doneAt } = await client.watches.get(run.watchId!);
      expect(doneAt).toBe(ended.updatedAt);
      expect(doneAt).not.toBe(ended.statusAt);
      await db.update(watches).set({ doneReason: null }).where(eq(watches.id, run.watchId!));
      await db.execute(sql.raw(backfill));
      expect(await reasonOf(db, run.watchId!)).toBe("run-end");
    });

    it("a Mark done at the time of a write to a run that is not ops or check keeps a null reason", async () => {
      const { client, db } = await setup();
      const run = await agentRun(client, "WT-1");
      expect(["ops", "check"]).not.toContain(run.kind);
      await client.runs.update(run.id, { status: "done" });
      await client.watches.done(run.watchId!);
      const { doneAt } = await client.watches.get(run.watchId!);
      expect(doneAt).not.toBeNull();
      await db.update(runs).set({ updatedAt: doneAt!, statusAt: doneAt! }).where(eq(runs.id, run.id));
      await db.update(watches).set({ doneReason: null }).where(eq(watches.id, run.watchId!));
      await db.execute(sql.raw(backfill));
      expect(await reasonOf(db, run.watchId!)).toBeNull();
    });

    it("a close of a check watch by the end of its check run gets run-end", async () => {
      const { client, db } = await setup();
      const source = await agentRun(client, "WT-1");
      await client.watches.setPr(source.watchId!, { prUrl: PR(7) });
      await client.checks.record({ runId: source.id, title: "The page loads", body: "GET / gives 200." });
      const { run } = await client.ops.start({ action: "release", team: "WT" });
      await client.runs.claim({ kind: "ops", team: "WT" });
      await startChecks(client, await client.releases.finish(run.id, { status: "done", sha: SHA, failedStep: null, prs: [{ number: 7, title: "PR 7", url: PR(7) }] }));
      await client.runs.update(run.id, { status: "done" });
      const check = (await client.runs.claim({ team: "WT" }))!;
      expect(check.kind).toBe("check");
      await client.runs.update(check.id, { status: "done" });
      expect((await client.watches.get(check.watchId!)).doneAt).not.toBeNull();
      await db.update(watches).set({ doneReason: null }).where(eq(watches.id, check.watchId!));
      await db.execute(sql.raw(backfill));
      expect(await reasonOf(db, check.watchId!)).toBe("run-end");
    });

    it("a close with the time of the merge keeps a null reason", async () => {
      const { client, db } = await setup();
      const { run, doneAt } = await closedOps(client);
      await db.update(watches).set({ doneReason: null, mergeDoneAt: doneAt }).where(eq(watches.id, run.watchId!));
      await db.execute(sql.raw(backfill));
      expect(await reasonOf(db, run.watchId!)).toBeNull();
    });

    it("a close with a reason keeps its reason", async () => {
      const { client, db } = await setup();
      const { run } = await closedOps(client);
      await db.update(watches).set({ doneReason: "left-team" }).where(eq(watches.id, run.watchId!));
      await db.execute(sql.raw(backfill));
      expect(await reasonOf(db, run.watchId!)).toBe("left-team");
    });

    it("a second run of the backfill changes no row", async () => {
      const { client, db } = await setup();
      const { run } = await closedOps(client);
      await db.update(watches).set({ doneReason: null }).where(eq(watches.id, run.watchId!));
      expect((await db.execute(sql.raw(backfill))).affectedRows).toBe(1);
      expect((await db.execute(sql.raw(backfill))).affectedRows).toBe(0);
      expect(await reasonOf(db, run.watchId!)).toBe("run-end");
    });
  });

  it("watch done: watchtower when the end of its check run closed it, and the title Release check", async () => {
    const { client } = await setup();
    const source = await agentRun(client, "WT-1");
    await client.watches.setPr(source.watchId!, { prUrl: PR(7) });
    await client.checks.record({ runId: source.id, title: "The page loads", body: "GET / gives 200." });
    const { run } = await client.ops.start({ action: "release", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await startChecks(client, await client.releases.finish(run.id, { status: "done", sha: SHA, failedStep: null, prs: [{ number: 7, title: "PR 7", url: PR(7) }] }));
    await client.runs.update(run.id, { status: "done" });
    const check = (await client.runs.claim({ team: "WT" }))!;
    expect(check.kind).toBe("check");
    await client.runs.update(check.id, { status: "done" });
    expect(byId(await all(client), `watch:${check.watchId}-done`)).toMatchObject({
      actor: "watchtower",
      text: "Closed at the end of the run.",
      watchTitle: "Release check",
    });
  });

  it("question asked and agent decided: the agent, with the question. An open question comes first", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    const open = await client.questions.create(questionInput(run.id));
    await db.update(questions).set({ createdAt: "2020-01-01T00:00:00.000Z" }).where(eq(questions.id, open.id));
    const other = await agentRun(client, "WT-2");
    const decided = await client.questions.record(decisionInput(other.id));
    const events = await all(client);
    expect(events[0]).toMatchObject({ id: questionAskedEventId(open.id), actor: "agent", kind: "question-asked", text: "Asked: Which store?", detail: null });
    expect(byId(events, `question:${decided.id}-decided`)).toMatchObject({ actor: "agent", kind: "question-decided", text: "Decided: Which store?", detail: "SQLite: The store is small." });
    expect(byId(events, questionAskedEventId(decided.id))).toBeUndefined();
    expect(byId(events, `question:${decided.id}-answered`)).toBeUndefined();
  });

  it("an open question of a stopped run does not come first: it goes by its time", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    const q = await client.questions.create(questionInput(run.id));
    await db.update(questions).set({ createdAt: "2020-01-01T00:00:00.000Z" }).where(eq(questions.id, q.id));
    expect((await all(client))[0]!.id).toBe(questionAskedEventId(q.id));
    await client.runs.stop(run.id);
    expect((await all(client))[0]!.id).not.toBe(questionAskedEventId(q.id));
    await client.watches.done(run.watchId!);
    expect((await client.questions.get(q.id)).status).toBe("open");
    await client.watches.create({ issue: "WT-107", prompt: "A newer event" }, { team: "WT" });
    const events = await all(client);
    expect(events[0]!.id).not.toBe(questionAskedEventId(q.id));
    expect(events.at(-1)).toMatchObject({ id: questionAskedEventId(q.id), at: "2020-01-01T00:00:00.000Z" });
  });

  it("an open question of a live run on a done watch (old data) does not come first: it goes by its time", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    const q = await client.questions.create(questionInput(run.id));
    await db.update(questions).set({ createdAt: "2020-01-01T00:00:00.000Z" }).where(eq(questions.id, q.id));
    expect((await all(client))[0]!.id).toBe(questionAskedEventId(q.id));
    await db.update(watches).set({ doneAt: new Date().toISOString() }).where(eq(watches.id, run.watchId!));
    expect((await client.runs.get(run.id)).stoppedAt).toBeNull();
    const events = await all(client);
    expect(events[0]!.id).not.toBe(questionAskedEventId(q.id));
    expect(events.at(-1)).toMatchObject({ id: questionAskedEventId(q.id), at: "2020-01-01T00:00:00.000Z" });
  });

  it("waiting is true only for an open question of a run that is not stopped, on a watch that is not done", async () => {
    const { client, db } = await setup();
    const live = await agentRun(client, "WT-1");
    const waits = await client.questions.create(questionInput(live.id));
    const stoppedRun = await agentRun(client, "WT-2");
    const ofStopped = await client.questions.create(questionInput(stoppedRun.id));
    await client.runs.stop(stoppedRun.id);
    const doneRun = await agentRun(client, "WT-3");
    const ofDone = await client.questions.create(questionInput(doneRun.id));
    await db.update(watches).set({ doneAt: new Date().toISOString() }).where(eq(watches.id, doneRun.watchId!));
    const answeredRun = await agentRun(client, "WT-4");
    const answered = await client.questions.create(questionInput(answeredRun.id));
    await client.questions.answer(answered.id, { optionKey: "b", text: "It is in the stack." });
    const decided = await client.questions.record(decisionInput((await agentRun(client, "WT-5")).id));
    const events = await all(client);
    expect((await client.questions.get(ofStopped.id)).status).toBe("open");
    expect((await client.questions.get(ofDone.id)).status).toBe("open");
    expect(events.filter((e) => e.waiting).map((e) => e.id)).toEqual([questionAskedEventId(waits.id)]);
    for (const id of [ofStopped.id, ofDone.id, answered.id]) expect(byId(events, questionAskedEventId(id))).toMatchObject({ waiting: false });
    expect(byId(events, `question:${answered.id}-answered`)).toMatchObject({ waiting: false });
    expect(byId(events, `question:${decided.id}-decided`)).toMatchObject({ waiting: false });
    expect(events.filter((e) => !e.kind.startsWith("question-")).length).toBeGreaterThan(0);
  });

  it("question answered: the actor of answered_by, with the answer", async () => {
    const { client } = await setup();
    const run = await agentRun(client, "WT-1");
    const q = await client.questions.create(questionInput(run.id));
    const answered = await client.questions.answer(q.id, { optionKey: "b", text: "It is in the stack." });
    const events = await all(client);
    expect(byId(events, `question:${q.id}-answered`)).toMatchObject({
      actor: "user",
      kind: "question-answered",
      at: answered.answer!.answeredAt,
      text: "Answered: Which store?",
      detail: "Postgres: It is in the stack.",
    });
    // The question is not open now, so it does not come first.
    expect(events[0]!.id).not.toBe(questionAskedEventId(q.id));
  });

  it("extraction filed, dropped and fixed: the actor of decided_by, with the title and the issue key", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    await client.runs.update(run.id, { worktree: "/wt/WT-1", branch: "wt-1", sdkSessionId: "sdk-1" });
    const filed = await client.extractions.record({ runId: run.id, ...extraction, title: "Filed one" });
    await client.extractions.file(filed.id);
    await client.extractions.link(filed.id, { issue: "WT-200" });
    const dropped = await client.extractions.record({ runId: run.id, ...extraction, title: "Dropped one" });
    await client.extractions.drop(dropped.id);
    const fixed = await client.extractions.record({ runId: run.id, ...extraction, title: "Fixed one" });
    await client.extractions.fixHere(fixed.id);
    await client.extractions.fixed(fixed.id, { runId: run.id, sha: SHA });
    const byJev = await client.extractions.record({ runId: run.id, ...extraction, title: "Dropped by Jev" });
    await client.extractions.drop(byJev.id);
    await db.update(extractions).set({ decidedBy: "jev" }).where(eq(extractions.id, byJev.id));
    const unfiled = await client.extractions.record({ runId: run.id, ...extraction, title: "Unfiled" });
    const events = await all(client);
    expect(byId(events, `extraction:${filed.id}-filed`)).toMatchObject({ actor: "user", kind: "extraction-filed", text: "Filed WT-200: Filed one", issue: "WT-1" });
    expect(byId(events, `extraction:${dropped.id}-dropped`)).toMatchObject({ actor: "user", kind: "extraction-dropped", text: "Dropped: Dropped one" });
    expect(byId(events, `extraction:${fixed.id}-fixed`)).toMatchObject({ actor: "user", kind: "extraction-fixed", text: "Fixed here: Fixed one" });
    expect(byId(events, `extraction:${byJev.id}-dropped`)).toMatchObject({ actor: "watchtower" });
    expect(events.filter((e) => e.id.startsWith(`extraction:${unfiled.id}`))).toEqual([]);
  });

  it("extraction: decided_by null has no actor, and decided_by watchtower is watchtower", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    const old = await client.extractions.record({ runId: run.id, ...extraction, title: "From before decidedBy" });
    await client.extractions.drop(old.id);
    await db.update(extractions).set({ decidedBy: null }).where(eq(extractions.id, old.id));
    const runner = await client.extractions.record({ runId: run.id, ...extraction, title: "Dropped by the runner" });
    await client.extractions.drop(runner.id);
    await db.update(extractions).set({ decidedBy: "watchtower" }).where(eq(extractions.id, runner.id));
    const events = await all(client);
    expect(byId(events, `extraction:${old.id}-dropped`)).toMatchObject({ actor: null });
    expect(byId(events, `extraction:${runner.id}-dropped`)).toMatchObject({ actor: "watchtower" });
  });

  it("the title of a watch with no issue title and no prompt: the issue key, else No prompt", async () => {
    const { client, db } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-9" }, { team: "WT" });
    const id = randomUUID();
    await db.insert(watches).values({ id, issue: null, team: "WT", createdAt: new Date().toISOString() });
    const events = await all(client);
    expect(byId(events, `watch:${watch.id}-started`)).toMatchObject({ watchTitle: "WT-9", issue: "WT-9" });
    expect(byId(events, `watch:${id}-started`)).toMatchObject({ watchTitle: "No prompt", issue: null });
  });

  it("messages: the user wrote, with the first line of the text. Agent messages are not in the feed", async () => {
    const { client } = await setup();
    const run = await agentRun(client, "WT-1");
    const mine = await client.watches.addMessage(run.watchId!, { text: "\nUse the cache.\nIt is faster." });
    const agent = await client.runs.addMessage(run.id, { text: "I will." });
    const events = await all(client);
    expect(byId(events, `message:${mine.id}-message`)).toMatchObject({ actor: "user", kind: "message", text: "Wrote: Use the cache.", at: mine.createdAt });
    expect(events.filter((e) => e.id.startsWith(`message:${agent.id}`))).toEqual([]);
  });

  it("messages: the Fix here message of Jev is watchtower, and a withdrawn Fix here message is not in the feed", async () => {
    const { client } = await setup({ extractionAuto: true });
    const run = await agentRun(client, "WT-1");
    await client.runs.update(run.id, { worktree: "/wt/WT-1" });
    const byJev = await client.extractions.record({ runId: run.id, ...extraction, title: "Fixed by Jev" });
    const probabilities = { file: 0.02, drop: 0.02, fix: 0.92, scope: 0.02, dev: 0.02 };
    await client.extractions.addHint(byJev.id, { question: EXTRACTION_QUESTION, model: "jev-latest@1.14.0", probabilities });
    expect(await client.extractions.get(byJev.id)).toMatchObject({ status: "fixing", decidedBy: "jev" });
    const withdrawn = await client.extractions.record({ runId: run.id, ...extraction, title: "Withdrawn" });
    await client.extractions.fixHere(withdrawn.id);
    await client.extractions.unfix(withdrawn.id);
    const messages = (await client.watches.messages(run.watchId!)).filter((m) => m.author === "user");
    expect(messages).toHaveLength(2);
    const [jev, mine] = messages;
    expect(mine!.withdrawnAt).not.toBeNull();
    const events = await all(client);
    expect(byId(events, `message:${jev!.id}-message`)).toMatchObject({ actor: "watchtower", kind: "message" });
    expect(byId(events, `message:${mine!.id}-message`)).toBeUndefined();
    expect(events.filter((e) => e.kind === "message" && e.actor === "user")).toEqual([]);
  });

  // A row from before the columns of ADR 0040: stopped_by, done_by, closed_by and messages.actor are null.
  it("a stop, a Mark done, a close and a message with null writer columns: the actor user, with no via", async () => {
    const { app, client, db } = await setup();
    const overseer = createClient({
      baseUrl: "http://watchtower.test",
      token: TOKEN,
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set(WRITER_HEADERS.actor, "overseer");
        return Promise.resolve(app.request(input instanceof Request ? input : String(input), { ...init, headers }));
      },
    });
    const run = await agentRun(client, "WT-1");
    const chatRun = await agentRun(client, null);
    await overseer.runs.stop(run.id);
    await overseer.watches.done(run.watchId!);
    await client.runs.update(chatRun.id, { status: "waiting" });
    const message = await overseer.chats.send(chatRun.chatId!, { text: "One more thing" });
    await overseer.chats.close(chatRun.chatId!);
    const ids = [`run:${run.id}-failed`, `watch:${run.watchId}-done`, `chat:${chatRun.chatId}-closed`, `message:${message.id}-message`];
    for (const e of ids) expect(byId(await all(client), e)).toMatchObject({ actor: "overseer", via: "overseer" });
    await db.update(runs).set({ stoppedBy: null, stoppedVia: null }).where(eq(runs.id, run.id));
    await db.update(watches).set({ doneBy: null, doneVia: null }).where(eq(watches.id, run.watchId!));
    await db.update(chats).set({ closedBy: null, closedVia: null }).where(eq(chats.id, chatRun.chatId!));
    await db.update(messages).set({ actor: null, via: null }).where(eq(messages.id, message.id));
    const events = await all(client);
    for (const e of ids) expect(byId(events, e)).toMatchObject({ actor: "user", via: null });
  });

  it("a Fix here message with a null actor: watchtower for the message of Jev, else the user", async () => {
    const { client, db } = await setup({ extractionAuto: true });
    const run = await agentRun(client, "WT-1");
    await client.runs.update(run.id, { worktree: "/wt/WT-1" });
    const byJev = await client.extractions.record({ runId: run.id, ...extraction, title: "Fixed by Jev" });
    const probabilities = { file: 0.02, drop: 0.02, fix: 0.92, scope: 0.02, dev: 0.02 };
    await client.extractions.addHint(byJev.id, { question: EXTRACTION_QUESTION, model: "jev-latest@1.14.0", probabilities });
    const byUser = await client.extractions.record({ runId: run.id, ...extraction, title: "Fixed by the user" });
    await client.extractions.fixHere(byUser.id);
    const [jev, mine] = (await client.watches.messages(run.watchId!)).filter((m) => m.author === "user");
    await db.update(messages).set({ actor: null, via: null }).where(eq(messages.watchId, run.watchId!));
    const events = await all(client);
    expect(byId(events, `message:${jev!.id}-message`)).toMatchObject({ actor: "watchtower", via: null });
    expect(byId(events, `message:${mine!.id}-message`)).toMatchObject({ actor: "user", via: null });
  });

  it("release done and failed: watchtower, with the tag and the number of PRs", async () => {
    const { client, db } = await setup();
    const one = await client.ops.start({ action: "release", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    const pr = (n: number) => ({ number: n, title: `PR ${n}`, url: PR(n) });
    const done = await client.releases.finish(one.run.id, { status: "done", sha: SHA, failedStep: null, prs: [pr(7), pr(8)] });
    await db.update(releases).set({ tag: "release-4", prevSha: "b".repeat(40) }).where(eq(releases.id, done.id));
    await client.runs.update(one.run.id, { status: "done" });
    const two = await client.ops.start({ action: "release", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    const failed = await client.releases.finish(two.run.id, { status: "failed", sha: SHA, failedStep: "make up", prs: [pr(9)] });
    const events = await all(client);
    expect(byId(events, `release:${done.id}-done`)).toMatchObject({
      actor: "watchtower",
      kind: "release-done",
      at: done.finishedAt,
      watchId: one.run.watchId,
      watchTitle: "Ops: release",
      text: "Release release-4 done with 2 PRs.",
      detail: null,
    });
    expect(byId(events, `release:${failed.id}-failed`)).toMatchObject({ actor: "watchtower", text: "Release failed with 1 PR.", detail: "make up" });
  });

  it("release with no PR list (a prsError, or no PUT before the end of its run): no count of PRs, and the prsError", async () => {
    const { client } = await setup();
    const one = await client.ops.start({ action: "release", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    const unread = await client.releases.finish(one.run.id, { status: "done", sha: SHA, failedStep: null, prs: [], prsError: "gh failed." });
    await client.runs.update(one.run.id, { status: "done" });
    const two = await client.ops.start({ action: "release", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(two.run.id, { status: "failed", error: "The supervisor stopped." });
    const ended = (await client.releases.list()).find((l) => l.runId === two.run.id)!;
    expect(ended).toMatchObject({ status: "failed", sha: null, prs: [] });
    const events = await all(client);
    expect(byId(events, `release:${unread.id}-done`)).toMatchObject({ text: "Release done.", detail: "gh failed." });
    expect(byId(events, `release:${ended.id}-failed`)).toMatchObject({ text: "Release failed.", detail: null });
    expect(events.filter((e) => e.text.includes("0 PRs"))).toEqual([]);
  });

  it("a first release (no prevSha): no count of PRs", async () => {
    const { client } = await setup();
    const { run } = await client.ops.start({ action: "release", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    const first = await client.releases.finish(run.id, { status: "done", sha: SHA, failedStep: null, prs: [] });
    expect(first.prevSha).toBeNull();
    const events = await all(client);
    expect(byId(events, `release:${first.id}-done`)).toMatchObject({ text: "Release done.", detail: null });
    expect(events.filter((e) => e.text.includes("0 PRs"))).toEqual([]);
  });

  it("each id has its source: a watch and a run with the same id (old data) give different ids", async () => {
    const { client, db } = await setup();
    const run = await claimedRun(client, "WT-1");
    await db.insert(watches).values({ id: run.id, issue: null, team: "WT", createdAt: new Date().toISOString() });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(run.id);
    const events = await all(client);
    expect(byId(events, `run:${run.id}-done`)).toMatchObject({ kind: "run-done" });
    expect(byId(events, `watch:${run.id}-done`)).toMatchObject({ kind: "watch-done" });
    expect(byId(events, `watch:${run.id}-started`)).toMatchObject({ kind: "watch-started" });
    expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
  });

  it("the actor filter gives only the events of the actor", async () => {
    const { client } = await setup();
    const run = await claimedRun(client, "WT-1");
    await client.watches.addMessage(run.watchId!, { text: "Hello" });
    await client.watches.create({ issue: "WT-2", startedBy: "watchtower" }, { team: "WT" });
    const every = await all(client);
    for (const actor of ["user", "agent", "watchtower"] as const) {
      const events = await all(client, actor);
      expect(events.length).toBeGreaterThan(0);
      expect(events).toEqual(every.filter((e) => e.actor === actor));
    }
  });

  it("pages through the feed with the cursor and gets each event once, in the order of one page", async () => {
    const { client, db } = await setup();
    for (const issue of ["WT-1", "WT-2", "WT-3"]) {
      const run = await agentRun(client, issue);
      await client.questions.create(questionInput(run.id));
      await client.watches.addMessage(run.watchId!, { text: `About ${issue}` });
    }
    // Two events in the same millisecond go on by id.
    const same = "2026-11-01T10:00:00.000Z";
    await db.update(watches).set({ createdAt: same });
    const [first] = await client.questions.list({ status: "open" });
    await client.questions.answer(first!.id, { optionKey: "a" });
    const whole = (await client.feed({ limit: FEED_PAGE_MAX })).events;
    // 3 watch starts, 3 questions, 3 messages and 1 answer. A question makes its run waiting, so no run is running.
    expect(whole).toHaveLength(10);
    const paged: FeedEvent[] = [];
    let before: string | undefined;
    for (let i = 0; i < 100; i++) {
      const page = await client.feed({ limit: 4, before });
      expect(page.events.length).toBeLessThanOrEqual(4);
      paged.push(...page.events);
      if (page.next === null) break;
      before = page.next;
    }
    expect(paged.map((e) => e.id)).toEqual(whole.map((e) => e.id));
    expect(new Set(paged.map((e) => e.id)).size).toBe(paged.length);
    // The open questions first, then the newest first.
    const open = paged.filter((e) => e.kind === "question-asked" && e.id !== questionAskedEventId(first!.id));
    expect(paged.slice(0, 2)).toEqual(open);
    const rest = paged.slice(2).map((e) => e.at);
    expect(rest).toEqual(rest.toSorted().reverse());
  });

  it("a page boundary in the open questions: pages of 1 give the events of one page", async () => {
    const { client, db } = await setup();
    for (const issue of ["WT-1", "WT-2", "WT-3"]) {
      const run = await agentRun(client, issue);
      await client.questions.create(questionInput(run.id));
    }
    await client.watches.create({ issue: "WT-108", prompt: "Chat" }, { team: "WT" });
    const whole = await all(client);
    expect(whole.slice(0, 3).map((e) => e.kind)).toEqual(["question-asked", "question-asked", "question-asked"]);
    expect(whole.length).toBeGreaterThan(3);
    expect((await paged(client, 1)).map((e) => e.id)).toEqual(whole.map((e) => e.id));
  });

  it("two events in the same millisecond with other microseconds: pages of 1 give the events of one page", async () => {
    const { client, db } = await setup();
    const one = await client.watches.create({ issue: "WT-109", prompt: "One" }, { team: "WT" });
    const two = await client.watches.create({ issue: "WT-110", prompt: "Two" }, { team: "WT" });
    await db.update(watches).set({ createdAt: "2026-11-01T10:00:00.123400Z" }).where(eq(watches.id, one.watch.id));
    await db.update(watches).set({ createdAt: "2026-11-01T10:00:00.123700Z" }).where(eq(watches.id, two.watch.id));
    const whole = await all(client);
    const same = whole.filter((e) => e.at === "2026-11-01T10:00:00.123Z");
    expect(same).toHaveLength(2);
    expect((await paged(client, 1)).map((e) => e.id)).toEqual(whole.map((e) => e.id));
  });

  it("pages of one actor, with events of other actors between, give the events of one page of the actor", async () => {
    const { client } = await setup();
    for (const issue of ["WT-1", "WT-2", "WT-3"]) {
      const run = await claimedRun(client, issue);
      await client.watches.addMessage(run.watchId!, { text: `About ${issue}` });
      await client.watches.create({ issue: `WT-1${issue.slice(3)}`, startedBy: "watchtower" }, { team: prefixTeam(`WT-1${issue.slice(3)}`) });
    }
    const every = await all(client);
    for (const actor of ["user", "agent", "watchtower"] as const) {
      const whole = await all(client, actor);
      expect(whole).toEqual(every.filter((e) => e.actor === actor));
      expect(await paged(client, 2, actor)).toEqual(whole);
    }
    expect((await client.feed({ limit: every.length })).next).toBeNull();
    expect((await client.feed({ limit: every.length - 1 })).next).not.toBeNull();
  });

  it("a page has at most limit events, 50 without a limit, and refuses a bad limit or cursor", async () => {
    const { call, client } = await setup();
    for (let i = 0; i < 3; i++) await client.watches.create({ issue: `WT-${i + 1}` }, { team: prefixTeam(`WT-${i + 1}`) });
    expect((await client.feed({ limit: 2 })).events).toHaveLength(2);
    expect((await call("GET", "/feed")).body.events).toHaveLength(3);
    expect((await call("GET", "/feed?limit=0")).status).toBe(400);
    expect((await call("GET", `/feed?limit=${FEED_PAGE_MAX + 1}`)).status).toBe(400);
    expect((await call("GET", "/feed?actor=jev")).status).toBe(400);
    expect((await call("GET", "/feed?before=not*base64")).status).toBe(400);
    const notKey = Buffer.from(JSON.stringify({ r: 2, t: "x", id: "" })).toString("base64url");
    expect((await call("GET", `/feed?before=${notKey}`)).status).toBe(400);
  });
});
