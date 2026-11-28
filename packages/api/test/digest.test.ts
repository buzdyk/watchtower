import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ExchangeCommit, type ExchangeFacts, RUN_TURN_OF_OTHER_RUNNER, type RunKind, type RunStatus } from "@watchtower/contract";
import { exchanges, messages, questions, runs, watches } from "../src/db/schema.ts";
import { setup, syncTodo } from "./helpers.ts";

// With tick, each now() of the api is 1 ms after the one before, so that two reads of the clock in one write differ.
const clock = vi.hoisted(() => ({ tick: false, calls: 0 }));
vi.mock("../src/http.ts", async (original) => {
  const http = await original<typeof import("../src/http.ts")>();
  return { ...http, now: () => (clock.tick ? new Date(Date.now() + ++clock.calls).toISOString() : http.now()) };
});
afterEach(() => {
  clock.tick = false;
});

type Db = Awaited<ReturnType<typeof setup>>["db"];

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);
// The time at minute n of the test day.
const t = (n: number) => `2026-11-01T00:${String(n).padStart(2, "0")}:00.000Z`;
const commit = (sha: string): ExchangeCommit => ({ sha, subject: "a change", files: ["src/a.ts"], added: 1, removed: 0 });
const AAA = "a".repeat(40);
const BBB = "b".repeat(40);
const CCC = "c".repeat(40);
const DDD = "d".repeat(40);
const options = [
  { key: "a", label: "Alpha", description: null },
  { key: "b", label: "Beta", description: null },
];

async function addWatch(db: Db, id: string) {
  await db.insert(watches).values({ id, issue: null, team: "WT", createdAt: t(0) });
}

async function addRun(
  db: Db,
  watchId: string,
  id: string,
  { kind, status, createdAt, statusAt = createdAt, handBack = null }: { kind: RunKind; status: RunStatus; createdAt: string; statusAt?: string; handBack?: { reason: "underscoped" | "too-big" | null; gap: string; at: string } | null },
) {
  await db.insert(runs).values({ id, watchId, issue: null, kind, status, createdAt, updatedAt: statusAt, statusAt, handBack });
}

type QuestionRow = { runId: string; status: "open" | "answered"; key?: string | null; text?: string | null; by?: string | null; via?: "overseer" | null; at?: string };
async function addQuestion(db: Db, question: string, { runId, status, key = null, text = null, by = null, via = null, at = t(1) }: QuestionRow) {
  await db.insert(questions).values({
    id: randomUUID(),
    runId,
    question,
    options,
    recommendation: "a",
    context: "",
    status,
    answerOptionKey: key,
    answerText: text,
    answeredBy: by,
    answeredAt: status === "answered" ? at : null,
    answeredVia: via,
    createdAt: t(1),
  });
}

type MessageRow = { runId?: string | null; author?: "user" | "agent"; via?: "overseer" | null; withdrawnAt?: string | null; subagent?: boolean; note?: boolean };
async function addMessage(db: Db, watchId: string, text: string, at: string, { runId = null, author = "user", via = null, withdrawnAt = null, subagent = false, note = false }: MessageRow = {}) {
  await db.insert(messages).values({
    id: randomUUID(),
    watchId,
    author,
    runId,
    text,
    createdAt: at,
    withdrawnAt,
    via,
    note,
    subagentId: subagent ? "tool-1" : null,
    subagentLabel: subagent ? "Explore" : null,
  });
}

// An exchange of the run, open when endedAt is null. commits null: the runner did not send them.
async function addExchange(db: Db, watchId: string, runId: string, n: number, endedAt: string | null, commits: ExchangeCommit[] | null) {
  await db.insert(exchanges).values({
    id: randomUUID(),
    runId,
    watchId,
    n,
    input: "start",
    inputText: "",
    activitySeq: 0,
    messageSeq: 0,
    questionSeq: 0,
    durationMs: 0,
    startedAt: t(1),
    endedAt,
    // The digest reads only the commits of the facts.
    facts: endedAt === null ? null : ({ commits } as unknown as ExchangeFacts),
  });
}

describe("GET /watches/:id/digest", () => {
  it("gives the facts of the runs created before the run before, oldest first, each with its run and head", async () => {
    const { db, client } = await setup();
    await addWatch(db, "w1");
    await addRun(db, "w1", "r1", { kind: "scoping", status: "done", createdAt: t(1), statusAt: t(10) });
    await addRun(db, "w1", "r2", { kind: "dev", status: "done", createdAt: t(11), statusAt: t(30), handBack: { reason: null, gap: "No store chosen.", at: t(29) } });
    await addRun(db, "w1", "r3", { kind: "handoff", status: "failed", createdAt: t(31), statusAt: t(40), handBack: { reason: "too-big", gap: "Two PRs.", at: t(39) } });
    await addRun(db, "w1", "r4", { kind: "dev", status: "queued", createdAt: t(50) });
    await addRun(db, "w1", "r5", { kind: "dev", status: "done", createdAt: t(55), statusAt: t(58) });

    // Answers of the user, of the user through the overseer, and of the overseer. An open question and an answer of
    // Watch Tower give no item. An agent answer is a decision. A question of a later run gives no item.
    await addQuestion(db, "Which store?", { runId: "r1", status: "answered", key: "a", by: "user", at: t(5) });
    await addQuestion(db, "Which name?", { runId: "r1", status: "answered", text: "Call it digest.", by: "user", via: "overseer", at: t(6) });
    await addQuestion(db, "Which port?", { runId: "r1", status: "answered", key: "b", text: "Beta fits.", by: "overseer", at: t(7) });
    await addQuestion(db, "Still open?", { runId: "r1", status: "open" });
    await addQuestion(db, "Closed?", { runId: "r2", status: "answered", text: "The run failed.", by: "watchtower", at: t(14) });
    await addQuestion(db, "Which shape?", { runId: "r2", status: "answered", key: "b", text: "Beta is smaller.", by: "agent", at: t(15) });
    await addQuestion(db, "Later?", { runId: "r5", status: "answered", key: "a", by: "user", at: t(56) });

    // User messages: before each run, through the overseer, withdrawn, and after the run before.
    await addMessage(db, "w1", "Start with the api.", "2026-11-01T00:00:30.000Z");
    await addMessage(db, "w1", "Keep it small.", t(12), { via: "overseer" });
    await addMessage(db, "w1", "Withdrawn.", t(13), { withdrawnAt: t(14) });
    await addMessage(db, "w1", "Too late.", t(52));
    // The replies of r1: the last message of the main agent is the text of its end, not a subagent message or a note.
    await addMessage(db, "w1", "First reply.", t(7), { runId: "r1", author: "agent" });
    await addMessage(db, "w1", "The spec is ready.", t(8), { runId: "r1", author: "agent" });
    await addMessage(db, "w1", "A subagent report.", t(9), { runId: "r1", author: "agent", subagent: true });
    await addMessage(db, "w1", "A runner note.", t(9), { runId: "r1", author: "agent", note: true });

    // The heads: an exchange with commits, one with null commits, one with no commits, one later with commits, and an
    // open exchange.
    await addExchange(db, "w1", "r1", 1, t(8), [commit(AAA), commit(BBB)]);
    await addExchange(db, "w1", "r2", 1, t(20), null);
    await addExchange(db, "w1", "r2", 2, t(28), []);
    await addExchange(db, "w1", "r3", 1, t(35), [commit(CCC)]);
    await addExchange(db, "w1", "r4", 1, null, null);

    const r1 = { id: "r1", kind: "scoping" };
    const r2 = { id: "r2", kind: "dev" };
    const r3 = { id: "r3", kind: "handoff" };
    expect(await client.watches.digest("w1", { before: "r4" })).toEqual({
      items: [
        { kind: "message", at: "2026-11-01T00:00:30.000Z", run: null, head: null, text: "Start with the api.", writer: "user" },
        { kind: "answer", at: t(5), run: r1, head: null, question: "Which store?", option: "Alpha", text: null, answeredBy: "user", via: null },
        { kind: "answer", at: t(6), run: r1, head: null, question: "Which name?", option: null, text: "Call it digest.", answeredBy: "user", via: "overseer" },
        { kind: "answer", at: t(7), run: r1, head: null, question: "Which port?", option: "Beta", text: "Beta fits.", answeredBy: "overseer", via: null },
        { kind: "run-end", at: t(10), run: r1, head: BBB, status: "done", text: "The spec is ready." },
        { kind: "message", at: t(12), run: r2, head: BBB, text: "Keep it small.", writer: "overseer" },
        { kind: "decision", at: t(15), run: r2, head: BBB, question: "Which shape?", pick: "Beta", reason: "Beta is smaller." },
        { kind: "hand-back", at: t(29), run: r2, head: BBB, reason: null, gap: "No store chosen." },
        { kind: "run-end", at: t(30), run: r2, head: BBB, status: "done", text: null },
        { kind: "hand-back", at: t(39), run: r3, head: CCC, reason: "too-big", gap: "Two PRs." },
        { kind: "run-end", at: t(40), run: r3, head: CCC, status: "failed", text: null },
      ],
    });
  });

  it("gives head null on each item of a watch with no exchange, and no items before the first run", async () => {
    const { db, client } = await setup();
    await addWatch(db, "w1");
    await addRun(db, "w1", "r1", { kind: "scoping", status: "done", createdAt: t(1), statusAt: t(10) });
    await addRun(db, "w1", "r2", { kind: "dev", status: "queued", createdAt: t(11) });
    await addQuestion(db, "Which store?", { runId: "r1", status: "answered", key: "a", by: "user", at: t(5) });
    const { items } = await client.watches.digest("w1", { before: "r2" });
    expect(items.map((item) => [item.kind, item.head])).toEqual([
      ["answer", null],
      ["run-end", null],
    ]);
    expect(await client.watches.digest("w1", { before: "r1" })).toEqual({ items: [] });
  });

  it("gives the run-end of a done run that a chat turn ended later the time, the reply and the head of that turn", async () => {
    const { db, client } = await setup();
    await addWatch(db, "w1");
    await addRun(db, "w1", "r1", { kind: "dev", status: "done", createdAt: t(1), statusAt: t(10) });
    await addRun(db, "w1", "r2", { kind: "scoping", status: "queued", createdAt: t(20) });
    await addMessage(db, "w1", "The PR is open.", t(9), { runId: "r1", author: "agent" });
    await addExchange(db, "w1", "r1", 1, t(10), [commit(AAA)]);
    // The chat turn keeps the statusAt of the end of the run.
    await addMessage(db, "w1", "Rename the table.", t(12));
    await addMessage(db, "w1", "Renamed.", t(13), { runId: "r1", author: "agent" });
    await addExchange(db, "w1", "r1", 2, t(14), [commit(BBB)]);
    const { items } = await client.watches.digest("w1", { before: "r2" });
    expect(items).toEqual([
      { kind: "message", at: t(12), run: { id: "r1", kind: "dev" }, head: AAA, text: "Rename the table.", writer: "user" },
      { kind: "run-end", at: t(14), run: { id: "r1", kind: "dev" }, head: BBB, status: "done", text: "Renamed." },
    ]);
  });

  it("gives the run-end of an earlier run the time, the head and the reply from before the run before, when an exchange of the run closes after it", async () => {
    const { db, client } = await setup();
    await addWatch(db, "w1");
    await addRun(db, "w1", "r1", { kind: "dev", status: "done", createdAt: t(1), statusAt: t(10) });
    await addRun(db, "w1", "r2", { kind: "scoping", status: "queued", createdAt: t(15) });
    await addMessage(db, "w1", "The PR is open.", t(9), { runId: "r1", author: "agent" });
    await addExchange(db, "w1", "r1", 1, t(10), [commit(AAA)]);
    // A chat turn of r1 after the creation of r2.
    await addMessage(db, "w1", "Renamed.", t(18), { runId: "r1", author: "agent" });
    await addExchange(db, "w1", "r1", 2, t(20), [commit(BBB)]);
    const { items } = await client.watches.digest("w1", { before: "r2" });
    expect(items).toEqual([{ kind: "run-end", at: t(10), run: { id: "r1", kind: "dev" }, head: AAA, status: "done", text: "The PR is open." }]);
  });

  it("gives the run-end of an earlier run the head and the reply of its end write in the ms of the creation of the run before", async () => {
    const { db, client } = await setup();
    await addWatch(db, "w1");
    await addRun(db, "w1", "r1", { kind: "dev", status: "done", createdAt: t(1), statusAt: t(15) });
    // r2 has the same createdAt and a higher seq: the end write of r1 committed first.
    await addRun(db, "w1", "r2", { kind: "scoping", status: "queued", createdAt: t(15) });
    await addMessage(db, "w1", "The PR is open.", t(15), { runId: "r1", author: "agent" });
    await addExchange(db, "w1", "r1", 1, t(15), [commit(AAA)]);
    // A user message in that ms stays after the run before.
    await addMessage(db, "w1", "Too late.", t(15));
    const { items } = await client.watches.digest("w1", { before: "r2" });
    expect(items).toEqual([{ kind: "run-end", at: t(15), run: { id: "r1", kind: "dev" }, head: AAA, status: "done", text: "The PR is open." }]);
  });

  it("gives no item for an answer of a question of an earlier run after the run before", async () => {
    const { db, client } = await setup();
    await addWatch(db, "w1");
    await addRun(db, "w1", "r1", { kind: "dev", status: "failed", createdAt: t(1), statusAt: t(10) });
    await addRun(db, "w1", "r2", { kind: "scoping", status: "queued", createdAt: t(15) });
    await addQuestion(db, "In time?", { runId: "r1", status: "answered", key: "a", by: "user", at: t(15) });
    await addQuestion(db, "Too late?", { runId: "r1", status: "answered", key: "b", by: "user", at: t(16) });
    const { items } = await client.watches.digest("w1", { before: "r2" });
    expect(items).toMatchObject([
      { kind: "run-end", at: t(10) },
      { kind: "answer", at: t(15), question: "In time?" },
    ]);
  });

  it("gives no run-end of an earlier run that is still queued", async () => {
    const { db, client } = await setup();
    await addWatch(db, "w1");
    await addRun(db, "w1", "r1", { kind: "dev", status: "queued", createdAt: t(1) });
    await addRun(db, "w1", "r2", { kind: "scoping", status: "done", createdAt: t(5), statusAt: t(6) });
    expect(await client.watches.digest("w1", { before: "r2" })).toEqual({ items: [] });
  });

  it("gives 404 when the run before is not in the watch, and when the watch does not exist", async () => {
    const { db, client } = await setup();
    await addWatch(db, "w1");
    await addWatch(db, "w2");
    await addRun(db, "w1", "r1", { kind: "dev", status: "done", createdAt: t(1) });
    await addRun(db, "w2", "r2", { kind: "dev", status: "queued", createdAt: t(2) });
    expect(await errorOf(client.watches.digest("w1", { before: "r2" }))).toMatchObject({ status: 404 });
    expect(await errorOf(client.watches.digest("w1", { before: "nope" }))).toMatchObject({ status: 404 });
    expect(await errorOf(client.watches.digest("w9", { before: "r1" }))).toMatchObject({ status: 404 });
  });
});

describe("Run.handBack", () => {
  it("is null on a new run, and the end of a dev run stores it, for the run reads and the digest", async () => {
    const { client } = await setup();
    await syncTodo(client);
    const { run } = await client.watches.create({ issue: "WT-1", kind: "dev" });
    expect(run.handBack).toBeNull();
    await client.runs.claim({ team: "WT" });
    const runner = randomUUID();
    const done = await client.runs.update(run.id, { status: "done", handBack: { reason: null, gap: "No store chosen." }, runner });
    expect(done.handBack).toEqual({ reason: null, gap: "No store chosen." });
    expect((await client.runs.get(run.id)).handBack).toEqual({ reason: null, gap: "No store chosen." });
    const next = await client.watches.startRun(run.watchId!, { kind: "scoping" });
    const { items } = await client.watches.digest(run.watchId!, { before: next.id });
    expect(items.filter((item) => item.kind === "hand-back")).toMatchObject([{ run: { id: run.id, kind: "dev" }, reason: null, gap: "No store chosen." }]);
  });

  it("gives the hand-back and the run-end of the end write the time and the head of that write", async () => {
    const { client } = await setup();
    await syncTodo(client);
    const { run } = await client.watches.create({ issue: "WT-1", kind: "dev" });
    const runner = randomUUID();
    await client.runs.claim({ runner, team: "WT" });
    clock.tick = true;
    await client.runs.update(run.id, { status: "done", commits: [commit(DDD)], handBack: { reason: null, gap: "No store chosen." }, runner });
    const next = await client.watches.startRun(run.watchId!, { kind: "scoping" });
    const { items } = await client.watches.digest(run.watchId!, { before: next.id });
    const [back, end] = [items.find((item) => item.kind === "hand-back")!, items.find((item) => item.kind === "run-end")!];
    expect([back.head, end.head]).toEqual([DDD, DDD]);
    expect(back.at).toBe(end.at);
  });

  it("gives the run-end of the end write the head of the commits of that write", async () => {
    const { client } = await setup();
    await syncTodo(client);
    const { run } = await client.watches.create({ issue: "WT-1", kind: "dev" });
    const runner = randomUUID();
    await client.runs.claim({ runner, team: "WT" });
    await client.runs.update(run.id, { status: "done", commits: [commit(AAA), commit(DDD)], runner });
    const next = await client.watches.startRun(run.watchId!, { kind: "scoping" });
    const { items } = await client.watches.digest(run.watchId!, { before: next.id });
    expect(items).toMatchObject([{ kind: "run-end", head: DDD, status: "done" }]);
  });

  it("takes handBack alone on a running handoff run, from the runner of the turn only, and refuses it on a run that is not running", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1", kind: "handoff" }, { team: "WT" });
    const runner = randomUUID();
    await client.runs.claim({ runner, team: "WT" });
    const stored = await client.runs.update(run.id, { handBack: { reason: "underscoped", gap: "Which store?" }, runner });
    expect(stored).toMatchObject({ status: "running", handedBack: false, handBack: { reason: "underscoped", gap: "Which store?" } });
    expect(await errorOf(client.runs.update(run.id, { handBack: { reason: "too-big", gap: "Other." }, runner: randomUUID() }))).toMatchObject({
      status: 409,
      body: { error: RUN_TURN_OF_OTHER_RUNNER },
    });
    expect((await client.runs.get(run.id)).handBack).toEqual({ reason: "underscoped", gap: "Which store?" });
    await client.runs.update(run.id, { status: "done", runner });
    expect(await errorOf(client.runs.update(run.id, { handBack: { reason: "too-big", gap: "Later." }, runner }))).toMatchObject({ status: 409 });
    expect((await client.runs.get(run.id)).handBack).toEqual({ reason: "underscoped", gap: "Which store?" });
  });
});
