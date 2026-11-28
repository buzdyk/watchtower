import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXTRACTION_QUESTION } from "@watchtower/contract";
import { extractionHints, runs, watches } from "../src/db/schema.ts";
import { ISSUE_WAIT_MS } from "../src/routes/extractions.ts";
import { agentRun, issueInput, setup } from "./helpers.ts";

const T0 = "2026-10-28T10:00:00.000Z";
const MODEL = "jev-latest@1.14.0";
const extraction = { title: "Retry the Linear sync", body: "It stops after one error.", team: "WT" } as const;
const probabilities = { file: 0.03, drop: 0.92, fix: 0.02, scope: 0.02, dev: 0.01 };

let clock = Date.parse(T0);
// Moves the clock one second, so that each row has its own createdAt.
const tick = () => vi.setSystemTime((clock += 1_000));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clock = Date.parse(T0);
  vi.setSystemTime(clock);
});
afterEach(() => {
  vi.useRealTimers();
});

// A watch on WT-1 with a running run, and an unfiled extraction of it.
async function recorded() {
  const t = await setup();
  await t.client.issues.upsert([issueInput({ key: "WT-1", title: "Sync the issues", description: "Keep a copy." })]);
  const run = await agentRun(t.client, "WT-1");
  tick();
  const e = await t.client.extractions.record({ runId: run.id, ...extraction });
  return { ...t, run, e };
}

describe("extraction hints", () => {
  it("lists an unfiled extraction with no hint as pending, with the issue, the text and the worktree", async () => {
    const { client, run, e } = await recorded();
    await client.runs.update(run.id, { worktree: "/wt/WT-1" });
    expect(await client.extractions.pendingHints(EXTRACTION_QUESTION, "WT")).toEqual([
      {
        extractionId: e.id,
        issue: { key: "WT-1", title: "Sync the issues", description: "Keep a copy." },
        ...extraction,
        dialog: [],
        worktree: "/wt/WT-1",
      },
    ]);
  });

  it("gives no issue in a chat, and no worktree when the latest run has none", async () => {
    const { client } = await setup();
    const run = await agentRun(client, null);
    await client.extractions.record({ runId: run.id, ...extraction });
    expect(await client.extractions.pendingHints(EXTRACTION_QUESTION, "WT")).toMatchObject([{ issue: null, worktree: null }]);
  });

  it("gives no worktree when the latest run is an answer run, as Fix here refuses it", async () => {
    const { client, db, run } = await recorded();
    await client.runs.update(run.id, { worktree: "/wt/WT-1" });
    await db.update(runs).set({ kind: "answer" }).where(eq(runs.id, run.id));
    expect(await client.extractions.pendingHints(EXTRACTION_QUESTION, "WT")).toMatchObject([{ worktree: null }]);
  });

  it("gives no worktree when the latest run is stopped, as Fix here refuses it", async () => {
    const { client, run } = await recorded();
    await client.runs.update(run.id, { worktree: "/wt/WT-1", status: "waiting" });
    await client.runs.stop(run.id);
    expect(await client.extractions.pendingHints(EXTRACTION_QUESTION, "WT")).toMatchObject([{ worktree: null }]);
  });

  it("gives the worktree of the dev run when the latest run is a queued handoff with no worktree yet", async () => {
    const { client, run } = await recorded();
    await client.runs.update(run.id, { worktree: "/wt/WT-1", sdkSessionId: "sdk-1" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.startRun(run.watchId!, { kind: "handoff", prompt: "" });
    expect(await client.extractions.pendingHints(EXTRACTION_QUESTION, "WT")).toMatchObject([{ worktree: "/wt/WT-1" }]);
  });

  it("gives no worktree when the latest run is a queued scoping run, as Fix here refuses it", async () => {
    const { client, run } = await recorded();
    await client.runs.update(run.id, { worktree: "/wt/WT-1", sdkSessionId: "sdk-1" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.startRun(run.watchId!, { kind: "scoping", prompt: "Scope more." });
    expect(await client.extractions.pendingHints(EXTRACTION_QUESTION, "WT")).toMatchObject([{ worktree: null }]);
  });

  it("gives no worktree when the latest run ended before its agent started, as Fix here refuses it", async () => {
    const { client, run } = await recorded();
    await client.runs.update(run.id, { worktree: "/wt/WT-1" });
    await client.runs.update(run.id, { status: "failed", error: "the agent did not start" });
    expect(await client.extractions.pendingHints(EXTRACTION_QUESTION, "WT")).toMatchObject([{ worktree: null }]);
  });

  it("lists no extraction while its watch names an issue that the store does not have, and lists it when the issue comes in", async () => {
    const { client } = await setup();
    const run = await agentRun(client, "WT-999");
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    expect(await client.extractions.pendingHints(EXTRACTION_QUESTION, "WT")).toEqual([]);
    await client.issues.upsert([issueInput({ key: "WT-999", title: "Sync the labels", description: "Keep them." })]);
    expect(await client.extractions.pendingHints(EXTRACTION_QUESTION, "WT")).toMatchObject([
      { extractionId: e.id, issue: { key: "WT-999", title: "Sync the labels", description: "Keep them." } },
    ]);
  });

  it("lists an extraction with the issue key only once it is ISSUE_WAIT_MS old and the store still does not have the issue", async () => {
    const { client } = await setup();
    const run = await agentRun(client, "WT-999");
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    vi.setSystemTime((clock += ISSUE_WAIT_MS - 1));
    expect(await client.extractions.pendingHints(EXTRACTION_QUESTION, "WT")).toEqual([]);
    vi.setSystemTime((clock += 1));
    expect(await client.extractions.pendingHints(EXTRACTION_QUESTION, "WT")).toMatchObject([
      { extractionId: e.id, issue: { key: "WT-999", title: null, description: null } },
    ]);
  });

  it("gives the dialog before the extraction: the user and the main agent, no subagent, oldest first", async () => {
    const t = await setup();
    const run = await agentRun(t.client, null);
    tick();
    await t.client.chats.send(run.chatId!, { text: "Fix the sync." });
    tick();
    await t.client.runs.addMessage(run.id, { text: "I read the sync." });
    tick();
    await t.client.runs.addMessage(run.id, { text: "A subagent reads.", subagent: { id: "toolu_1", label: "Read" } });
    tick();
    const e = await t.client.extractions.record({ runId: run.id, ...extraction });
    tick();
    await t.client.runs.addMessage(run.id, { text: "After the extraction." });
    const [pending] = await t.client.extractions.pendingHints(EXTRACTION_QUESTION, "WT");
    expect(pending).toMatchObject({
      extractionId: e.id,
      dialog: [
        { author: "user", text: "Fix the sync." },
        { author: "agent", text: "I read the sync." },
      ],
    });
  });

  it("gives the last 20 messages of the dialog", async () => {
    const t = await setup();
    const run = await agentRun(t.client, null);
    for (let i = 0; i < 25; i++) {
      tick();
      await t.client.runs.addMessage(run.id, { text: `m${i}` });
    }
    tick();
    await t.client.extractions.record({ runId: run.id, ...extraction });
    const [pending] = await t.client.extractions.pendingHints(EXTRACTION_QUESTION, "WT");
    expect(pending!.dialog.map((m) => m.text)).toEqual(Array.from({ length: 20 }, (_, i) => `m${i + 5}`));
  });

  it("gives no note of the runner in the dialog of a watch", async () => {
    const t = await setup();
    await t.client.issues.upsert([issueInput({ key: "WT-1" })]);
    const run = await agentRun(t.client, "WT-1");
    tick();
    await t.client.runs.addMessage(run.id, { text: "I read the sync." });
    tick();
    await t.client.runs.addMessage(run.id, { text: "Your message waits: the run is running.", note: true });
    tick();
    await t.client.extractions.record({ runId: run.id, ...extraction });
    const [pending] = await t.client.extractions.pendingHints(EXTRACTION_QUESTION, "WT");
    expect(pending!.dialog).toEqual([{ author: "agent", text: "I read the sync." }]);
  });

  it("gives the last 20 messages of the dialog of a chat, and a note of the runner uses up no slot", async () => {
    const t = await setup();
    const run = await agentRun(t.client, null);
    for (let i = 0; i < 25; i++) {
      tick();
      await t.client.runs.addMessage(run.id, { text: `m${i}` });
      tick();
      await t.client.runs.addMessage(run.id, { text: `note ${i}`, note: true });
    }
    tick();
    await t.client.extractions.record({ runId: run.id, ...extraction });
    const [pending] = await t.client.extractions.pendingHints(EXTRACTION_QUESTION, "WT");
    expect(pending!.dialog.map((m) => m.text)).toEqual(Array.from({ length: 20 }, (_, i) => `m${i + 5}`));
  });

  // The runner cuts the dialog after its secret filter, so a cut here can not split a secret.
  it("gives each message whole, also over 8,000 characters", async () => {
    const t = await setup();
    const run = await agentRun(t.client, null);
    tick();
    await t.client.runs.addMessage(run.id, { text: "a".repeat(9_000) });
    tick();
    await t.client.extractions.record({ runId: run.id, ...extraction });
    const [pending] = await t.client.extractions.pendingHints(EXTRACTION_QUESTION, "WT");
    expect(pending!.dialog).toEqual([{ author: "agent", text: "a".repeat(9_000) }]);
  });

  it("stores the hint and sends it on the extraction, and the extraction is not pending anymore", async () => {
    const { client, run, e } = await recorded();
    tick();
    const hint = await client.extractions.addHint(e.id, { question: EXTRACTION_QUESTION, model: MODEL, probabilities });
    expect(hint).toEqual({
      extractionId: e.id,
      question: EXTRACTION_QUESTION,
      model: MODEL,
      probabilities,
      answer: "drop",
      createdAt: new Date(clock).toISOString(),
    });
    expect((await client.extractions.get(e.id)).hint).toEqual(hint);
    expect((await client.extractions.list()).items[0]?.hint).toEqual(hint);
    expect((await client.watches.extractions(run.watchId!))[0]?.hint).toEqual(hint);
    expect(await client.extractions.pendingHints(EXTRACTION_QUESTION, "WT")).toEqual([]);
  });

  it("stores no answer when no action has 0.9 or more", async () => {
    const { client, e } = await recorded();
    const hint = await client.extractions.addHint(e.id, {
      question: EXTRACTION_QUESTION,
      model: MODEL,
      probabilities: { file: 0.5, drop: 0.1, fix: 0.1, scope: 0.2, dev: 0.1 },
    });
    expect(hint.answer).toBeNull();
  });

  it("lists no filed, filing, dropped, fixing or fixed extraction, and keeps a stored hint", async () => {
    const { client, run, e } = await recorded();
    await client.runs.update(run.id, { worktree: "/wt/WT-1" });
    await client.extractions.addHint(e.id, { question: EXTRACTION_QUESTION, model: MODEL, probabilities });
    await client.extractions.drop(e.id);
    const filing = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(filing.id);
    const filed = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(filed.id);
    await client.extractions.link(filed.id, { issue: "WT-9" });
    const fixing = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.fixHere(fixing.id);
    const fixed = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.fixHere(fixed.id);
    await client.extractions.fixed(fixed.id, { runId: run.id, sha: "a".repeat(40) });

    expect(await client.extractions.pendingHints(EXTRACTION_QUESTION, "WT")).toEqual([]);
    expect((await client.extractions.get(e.id)).hint).toMatchObject({ answer: "drop" });
  });

  // The API does not mark a watch done while it has an unfiled extraction. The check covers a store that has one.
  it("lists no extraction on a watch that is done", async () => {
    const { client, db, run } = await recorded();
    await db.update(watches).set({ doneAt: new Date(clock).toISOString() }).where(eq(watches.id, run.watchId!));
    expect(await client.extractions.pendingHints(EXTRACTION_QUESTION, "WT")).toEqual([]);
  });

  it("lists each unfiled extraction again for a new variant, and keeps the old hints", async () => {
    const { client, e } = await recorded();
    await client.extractions.addHint(e.id, { question: EXTRACTION_QUESTION, model: MODEL, probabilities });
    expect(await client.extractions.pendingHints("extraction@v2", "WT")).toMatchObject([{ extractionId: e.id }]);
    const next = await client.extractions.addHint(e.id, { question: "extraction@v2", model: MODEL, probabilities });
    expect(next.question).toBe("extraction@v2");
    // The extraction sends the hint for EXTRACTION_QUESTION.
    expect((await client.extractions.get(e.id)).hint?.question).toBe(EXTRACTION_QUESTION);
  });

  // Two requests at the same time both see no hint before the insert. PGlite runs one transaction at a time,
  // so the test makes a read of the hints see no row, as the second request of a race does.
  it("returns 409, not 500, when the hint for the question comes in after the check", async () => {
    const { client, db, call, e } = await recorded();
    const input = { question: EXTRACTION_QUESTION, model: MODEL, probabilities };
    await client.extractions.addHint(e.id, input);
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementation(((fn: (tx: unknown) => unknown) =>
      transaction((tx) =>
        fn(
          new Proxy(tx, {
            get(target, key, receiver) {
              if (key !== "select") return Reflect.get(target, key, receiver);
              return (selection?: Record<string, unknown>) =>
                selection?.id === extractionHints.id
                  ? { from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }) }
                  : target.select(selection as never);
            },
          }),
        ) as never,
      )) as never);
    expect(await call("POST", `/extractions/${e.id}/hints`, input)).toEqual({
      status: 409,
      body: { error: "the extraction has a hint for this question" },
    });
  });

  it("returns 409 on an extraction that is not unfiled or is filing, and on a second hint for the question", async () => {
    const { client, call, run, e } = await recorded();
    const input = { question: EXTRACTION_QUESTION, model: MODEL, probabilities };
    expect((await call("POST", `/extractions/${e.id}/hints`, input)).status).toBe(201);
    expect(await call("POST", `/extractions/${e.id}/hints`, input)).toEqual({
      status: 409,
      body: { error: "the extraction has a hint for this question" },
    });

    const dropped = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.drop(dropped.id);
    expect((await call("POST", `/extractions/${dropped.id}/hints`, input)).status).toBe(409);
    const filing = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(filing.id);
    expect((await call("POST", `/extractions/${filing.id}/hints`, input)).status).toBe(409);

    expect((await call("POST", "/extractions/nope/hints", input)).status).toBe(404);
    const fresh = await client.extractions.record({ runId: run.id, ...extraction });
    expect((await call("POST", `/extractions/${fresh.id}/hints`, { ...input, probabilities: { file: 1 } })).status).toBe(400);
    expect((await call("GET", "/extractions/hints/pending")).status).toBe(400);
  });
});
