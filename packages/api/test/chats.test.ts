import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { CANCELED_BY_USER, type Client, isCanceled } from "@watchtower/contract";
import { questions, wakeups } from "../src/db/schema.ts";
import { asHandoff, decisionInput, findingInput, questionInput, reviewInput, setup, startRun } from "./helpers.ts";

// A chat is its own entity, not a watch (ADR 0038). More than one chat can be open (ADR 0019).

const report = (client: Client, team: string) => client.runner.report({ claimStop: null, usageLimit: null }, { team });
const extraction = { title: "Retry the Linear sync", body: "It stops after one error.", team: "WT" } as const;
const items = [{ issue: "WT-7", summary: "It fits." }];

// A chat whose first run has an agent with a session, and the run in the status.
async function chatWithAgent(client: Client, status: "running" | "waiting" | "done" = "running") {
  const { chat, run } = await client.chats.start({ prompt: "Look into the logs" });
  await client.runs.update(run.id, { status: "running", sdkSessionId: "s-1" });
  if (status !== "running") await client.runs.update(run.id, { status });
  return { chat, run };
}

describe("POST /chats", () => {
  it("starts a chat and a queued chat run, of the team of the input, else WT, by the user", async () => {
    const { call, client } = await setup();
    const started = await call("POST", "/chats", { prompt: "Write an ADR" });
    expect(started.status).toBe(201);
    expect(started.body.chat).toMatchObject({ team: "WT", startedBy: "user", closedAt: null });
    expect(started.body.run).toMatchObject({
      chatId: started.body.chat.id,
      watchId: null,
      issue: null,
      kind: "chat",
      prompt: "Write an ADR",
      status: "queued",
    });
    await report(client, "NS");
    expect((await client.chats.start({ prompt: "Look", team: "NS", startedBy: "agent" })).chat).toMatchObject({ team: "NS", startedBy: "agent" });
  });

  it("gives 400 for a team other than WT with no runner report, and for an empty prompt", async () => {
    const { call, client } = await setup();
    expect(await call("POST", "/chats", { prompt: "Look", team: "NS" })).toEqual({
      status: 400,
      body: { error: "team NS has no runner", issues: [{ path: "team", message: "team NS has no runner" }] },
    });
    expect((await call("POST", "/chats", { prompt: "  " })).status).toBe(400);
    expect(await client.chats.list()).toEqual([]);
  });

  it("starts a second chat while the first is open", async () => {
    const { client } = await setup();
    await client.chats.start({ prompt: "Write an ADR" });
    await client.chats.start({ prompt: "Another" });
    expect(await client.chats.list()).toHaveLength(2);
  });
});

describe("the watch routes refuse a chat", () => {
  it("POST /watches with kind chat, or with no issue: 400", async () => {
    const { call, client } = await setup();
    const noIssue = await call("POST", "/watches", { prompt: "Look" });
    expect(noIssue).toEqual({
      status: 400,
      body: {
        error: "validation failed",
        issues: [{ path: "issue", message: "a watch needs an issue: start a chat at /chats" }],
      },
    });
    const chat = await call("POST", "/watches?team=WT", { issue: "WT-1", kind: "chat" });
    expect(chat.status).toBe(400);
    expect(chat.body.issues.map((i: { path: string }) => i.path)).toEqual(["kind"]);
    expect(await client.watches.list()).toEqual([]);
  });

  it("POST /watches/:id/runs and POST /runs with kind chat: 400", async () => {
    const { call, client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    for (const [path, body] of [
      [`/watches/${watch.id}/runs`, { kind: "chat", prompt: "Go on" }],
      ["/runs", { watchId: watch.id, kind: "chat", prompt: "Go on" }],
    ] as const) {
      const { status, body: error } = await call("POST", path, body);
      expect(status).toBe(400);
      expect(error.issues.map((i: { path: string }) => i.path)).toEqual(["kind"]);
    }
  });

  it("GET /watches lists no chat, and GET /watches/:id of a chat gives 404", async () => {
    const { call, client } = await setup();
    const { chat } = await client.chats.start({ prompt: "Look" });
    await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect((await client.watches.list()).map((w) => w.issue)).toEqual(["WT-1"]);
    expect(await call("GET", `/watches/${chat.id}`)).toEqual({ status: 404, body: { error: "watch not found" } });
    expect((await call("POST", `/watches/${chat.id}/messages`, { text: "Hi" })).status).toBe(404);
  });
});

describe("GET /chats", () => {
  it("lists the open chats newest first, with the title facts and the status of the latest run", async () => {
    const { client } = await setup();
    const first = await client.chats.start({ prompt: "\nWrite an ADR\nabout chats" });
    const second = await client.chats.start({ prompt: "Look into the logs" });
    await client.runs.update(first.run.id, { status: "running" });
    await client.extractions.record({ runId: first.run.id, ...extraction });
    await client.runs.update(first.run.id, { status: "done" });
    const facts = { titleSource: "prompt", titleRefreshing: false };
    expect(await client.chats.list()).toEqual([
      { ...second.chat, ...facts, title: "Look into the logs", latestRun: { status: "queued", stoppedAt: null, error: null }, extractions: { filed: 0, total: 0 } },
      { ...first.chat, ...facts, title: "Write an ADR", latestRun: { status: "done", stoppedAt: null, error: null }, extractions: { filed: 0, total: 1 } },
    ]);
  });

  it("gives the stop and the cancel error in latestRun of a chat whose queued run the user canceled", async () => {
    const { client } = await setup();
    const { chat, run } = await client.chats.start({ prompt: "Look into the logs" });
    const canceled = await client.runs.cancel(run.id);
    const [item] = await client.chats.list();
    expect(item!.id).toBe(chat.id);
    expect(item!.latestRun).toEqual({ status: "failed", stoppedAt: canceled.stoppedAt, error: CANCELED_BY_USER });
    expect(canceled.stoppedAt).not.toBeNull();
    expect(isCanceled(item!.latestRun!)).toBe(true);
  });

  it("lists the closed chats with closed=true, and the open ones by default and with closed=false", async () => {
    const { call, client } = await setup();
    const open = await client.chats.start({ prompt: "Open" });
    const closed = await client.chats.start({ prompt: "Closed" });
    await client.runs.update(closed.run.id, { status: "done" });
    await client.chats.close(closed.chat.id);
    expect((await client.chats.list()).map((c) => c.id)).toEqual([open.chat.id]);
    expect((await client.chats.list({ closed: false })).map((c) => c.id)).toEqual([open.chat.id]);
    expect((await client.chats.list({ closed: true })).map((c) => c.id)).toEqual([closed.chat.id]);
    expect((await call("GET", "/chats?closed=yes")).status).toBe(400);
  });
});

describe("GET /chats/:id", () => {
  it("gives the chat with its runs, suggestions, searches and waits, and 404 for a watch id", async () => {
    const { call, client } = await setup();
    const { chat, run } = await chatWithAgent(client);
    await client.chats.suggest(chat.id, { runId: run.id, items });
    expect(await client.chats.get(chat.id)).toMatchObject({
      ...chat,
      runs: [{ id: run.id, kind: "chat", chatId: chat.id }],
      suggestions: [{ chatId: chat.id, watchId: null, runId: run.id, items }],
      searches: [],
      messageWaits: false,
      latestRunUnstarted: false,
    });
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect(await call("GET", `/chats/${watch.id}`)).toEqual({ status: 404, body: { error: "chat not found" } });
  });

  it("takes a suggestion only of a run of the chat", async () => {
    const { call, client } = await setup();
    const { chat } = await chatWithAgent(client);
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const { status, body } = await call("POST", `/chats/${chat.id}/suggestions`, { runId: run.id, items });
    expect(status).toBe(400);
    expect(body.error).toBe("the run is not a run of the chat");
  });

  it("lists the extractions and the activity of the runs of the chat", async () => {
    const { client } = await setup();
    const { chat, run } = await chatWithAgent(client);
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    expect(recorded).toMatchObject({ chatId: chat.id, watchId: null, status: "unfiled" });
    expect(await client.chats.extractions(chat.id)).toEqual([recorded]);
    const at = new Date().toISOString();
    await client.runs.addActivity(run.id, { kind: "tool", tool: "Read", summary: "Read a file", status: "ok", at });
    expect((await client.chats.activity(chat.id)).map((a) => a.summary)).toEqual(["Read a file"]);
  });
});

describe("POST /chats/:id/messages", () => {
  it("takes a message in an open chat, and a chat-reply wakeup resumes the latest run", async () => {
    const { call, client } = await setup();
    const { chat, run } = await chatWithAgent(client, "done");
    const sent = await call("POST", `/chats/${chat.id}/messages`, { text: "Go on" });
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({ chatId: chat.id, watchId: null, author: "user", text: "Go on" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([expect.objectContaining({ runId: run.id, reason: "chat-reply", refId: sent.body.id })]);
    expect((await client.chats.messages(chat.id)).map((m) => m.text)).toEqual(["Go on"]);
    expect((await client.chats.get(chat.id)).messageWaits).toBe(true);
    // The agent text goes into the messages of the chat.
    expect(await client.runs.addMessage(run.id, { text: "On it" })).toMatchObject({ chatId: chat.id, watchId: null });
  });

  it("gives 409 in a closed chat", async () => {
    const { call, client } = await setup();
    const { chat } = await chatWithAgent(client, "done");
    await client.chats.close(chat.id);
    expect(await call("POST", `/chats/${chat.id}/messages`, { text: "Go on" })).toEqual({ status: 409, body: { error: "the chat is closed" } });
    expect(await client.chats.messages(chat.id)).toEqual([]);
  });
});

describe("POST /chats/:id/runs", () => {
  it("starts a new run in a chat whose run failed before a session, and the waiting message reaches the new run", async () => {
    const { call, client } = await setup();
    const { chat, run } = await client.chats.start({ prompt: "Look into the logs" });
    await client.runs.update(run.id, { status: "running" });
    await client.runs.update(run.id, { status: "failed", error: "The checkout failed." });
    const message = await client.chats.send(chat.id, { text: "Go on" });
    // No agent has a session, so no wakeup goes to the failed run.
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
    expect(await client.chats.get(chat.id)).toMatchObject({ messageWaits: true, latestRunUnstarted: true });
    const started = await call("POST", `/chats/${chat.id}/runs`, { prompt: "Look into the logs" });
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({ chatId: chat.id, watchId: null, issue: null, kind: "chat", prompt: "Look into the logs", status: "queued" });
    expect((await client.chats.get(chat.id)).latestRunUnstarted).toBe(false);
    await client.runs.update(started.body.id, { status: "running", sdkSessionId: "s-2" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([expect.objectContaining({ runId: started.body.id, reason: "chat-reply", refId: message.id })]);
  });

  it("gives 409 when the chat has an active run or is closed, 400 for an empty prompt and 404 for a watch", async () => {
    const { call, client } = await setup();
    const { chat, run } = await client.chats.start({ prompt: "Look" });
    for (const status of ["queued", "running", "waiting", "interrupted"] as const) {
      if (status === "running") await client.runs.update(run.id, { status, sdkSessionId: "s-1" });
      if (status === "waiting") await client.runs.update(run.id, { status });
      if (status === "interrupted") {
        await client.runs.update(run.id, { status: "running" });
        await client.runs.interrupt(run.id, "The runner stopped.");
      }
      expect(await call("POST", `/chats/${chat.id}/runs`, { prompt: "Look" }), status).toEqual({ status: 409, body: { error: "the chat has an active run" } });
    }
    await client.runs.update(run.id, { status: "done" });
    expect((await call("POST", `/chats/${chat.id}/runs`, { prompt: " " })).status).toBe(400);
    await client.chats.close(chat.id);
    expect(await call("POST", `/chats/${chat.id}/runs`, { prompt: "Look" })).toEqual({ status: 409, body: { error: "the chat is closed" } });
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect((await call("POST", `/chats/${watch.id}/runs`, { prompt: "Look" })).status).toBe(404);
    expect((await client.chats.get(chat.id)).runs).toHaveLength(1);
  });
});

describe("Close and Open", () => {
  it("Close gives 409 while the chat run is queued, running or interrupted", async () => {
    const { call, client } = await setup();
    const { chat, run } = await client.chats.start({ prompt: "Look" });
    const refused = { status: 409, body: { error: "the chat run is queued, running or interrupted" } };
    expect(await call("POST", `/chats/${chat.id}/close`)).toEqual(refused);
    await client.runs.update(run.id, { status: "running", sdkSessionId: "s-1" });
    expect(await call("POST", `/chats/${chat.id}/close`)).toEqual(refused);
    // The runner resumes an interrupted run, and its turn would end in a closed chat.
    await client.runs.interrupt(run.id, "The runner stopped.");
    expect(await call("POST", `/chats/${chat.id}/close`)).toEqual(refused);
    expect(await client.runs.get(run.id)).toMatchObject({ status: "interrupted" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([expect.objectContaining({ runId: run.id, reason: "runner-restarted" })]);
    expect((await client.chats.get(chat.id)).closedAt).toBeNull();
  });

  it("Close sets closedAt, ends a waiting run done, acks each wakeup with delivered false and keeps the unfiled extractions", async () => {
    const { client, db } = await setup();
    const { chat, run } = await chatWithAgent(client, "waiting");
    await client.runs.update(run.id, { status: "running" });
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    const filed = await client.extractions.record({ runId: run.id, ...extraction, title: "File it" });
    await client.runs.update(run.id, { status: "waiting" });
    await client.extractions.file(filed.id);
    const message = await client.chats.send(chat.id, { text: "Go on" });
    expect((await client.wakeups.pending({ team: "WT" })).map((w) => w.reason).sort()).toEqual(["chat-reply", "file-extraction"]);
    const closed = await client.chats.close(chat.id);
    expect(closed.closedAt).not.toBeNull();
    expect(await client.runs.get(run.id)).toMatchObject({ status: "done" });
    // The runner still files the filed extraction.
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([expect.objectContaining({ reason: "file-extraction", refId: filed.id })]);
    const rows = await db.select().from(wakeups).where(eq(wakeups.runId, run.id));
    expect(rows.find((w) => w.reason === "chat-reply")).toMatchObject({ refId: message.id, ackedAt: expect.any(String), delivered: false });
    expect((await client.chats.extractions(chat.id)).find((e) => e.id === recorded.id)).toMatchObject({ status: "unfiled" });
    // The message waits again: Open and a new message send it with the new one.
    expect((await client.chats.get(chat.id)).messageWaits).toBe(true);
    // A closed chat stays as it is.
    expect(await client.chats.close(chat.id)).toEqual(closed);
  });

  it("Close dismisses an open question of the chat: watchtower answers it", async () => {
    const { client, db } = await setup();
    const { chat, run } = await chatWithAgent(client, "waiting");
    // A chat run asks no question, but a chat moved from a watch can have one (ADR 0038).
    const at = new Date().toISOString();
    const { question, recommendation } = questionInput(run.id);
    const options = [{ key: "a", label: "SQLite", description: null }];
    await db.insert(questions).values({ id: "q-1", runId: run.id, question, options, recommendation, context: "", status: "open", createdAt: at });
    // GET /questions gives the question with its chat, so the inbox links it to the chat.
    expect(await client.questions.list({ status: "open" })).toEqual([expect.objectContaining({ id: "q-1", runId: run.id, watchId: null, chatId: chat.id })]);
    await client.chats.close(chat.id);
    expect(await client.questions.get("q-1")).toMatchObject({
      status: "answered",
      chatId: chat.id,
      answer: { optionKey: null, text: "The chat is closed. No run reads this answer.", answeredBy: "watchtower" },
    });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("Close keeps a file-extraction wakeup: the runner still files the extraction", async () => {
    const { client } = await setup();
    const { chat, run } = await chatWithAgent(client);
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    await client.runs.update(run.id, { status: "done" });
    await client.extractions.file(recorded.id);
    await client.chats.close(chat.id);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([expect.objectContaining({ reason: "file-extraction", refId: recorded.id })]);
  });

  it("Open sets closedAt null, an open chat stays as it is, and the chat takes messages again", async () => {
    const { client } = await setup();
    const { chat } = await chatWithAgent(client, "done");
    expect(await client.chats.open(chat.id)).toEqual(chat);
    await client.chats.close(chat.id);
    expect((await client.chats.open(chat.id)).closedAt).toBeNull();
    expect((await client.chats.send(chat.id, { text: "Again" })).chatId).toBe(chat.id);
  });

  it("a closed chat gets no turn: the change to running of its run gives 409", async () => {
    const { call, client } = await setup();
    const { chat, run } = await chatWithAgent(client, "done");
    await client.chats.close(chat.id);
    expect(await call("PATCH", `/runs/${run.id}`, { status: "running" })).toEqual({ status: 409, body: { error: "the chat is closed" } });
  });
});

describe("a chat run makes no question, decision, ask, check or review", () => {
  it("gives 400 on runId for each", async () => {
    const { call, client, db } = await setup();
    const { run } = await chatWithAgent(client);
    const refusals: [string, unknown, string][] = [
      ["/questions", questionInput(run.id), "a chat run makes no question"],
      ["/questions/decisions", decisionInput(run.id), "a chat run makes no decision"],
      ["/asks", { runId: run.id, title: "Merge it", body: "Merge PR 7." }, "a chat run makes no ask"],
      ["/checks", { runId: run.id, title: "Check it", body: "Open the page." }, "a chat run makes no check"],
      ["/reviews", reviewInput(run.id), "a chat run makes no review"],
    ];
    for (const [path, body, error] of refusals) {
      expect(await call("POST", path, body), path).toEqual({ status: 400, body: { error, issues: [{ path: "runId", message: error }] } });
    }
    // A review of a watch run takes no finding answer from a chat run.
    const { run: author } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const review = await client.reviews.create(reviewInput((await asHandoff(db, author)).id));
    const finding = await client.reviews.addFinding(review.id, { ...findingInput("B1"), severity: "blocking" });
    const answer = await call("POST", `/findings/${finding.id}/answers`, { triage: "answer", body: "Fine.", authorRunId: run.id });
    expect(answer.status).toBe(400);
  });
});

describe("a chat starts watches", () => {
  it("Scope of a chat extraction starts a new watch on the issue at the link", async () => {
    const { client } = await setup();
    const { chat, run } = await chatWithAgent(client);
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(recorded.id, { then: "scope" });
    const linked = await client.extractions.link(recorded.id, { issue: "WT-9" });
    expect(linked).toMatchObject({ status: "filed", issue: "WT-9", chatId: chat.id });
    const watch = await client.watches.get(linked.startedWatchId!);
    expect(watch).toMatchObject({ issue: "WT-9", team: "WT" });
    expect(watch.runs).toEqual([expect.objectContaining({ kind: "scoping", status: "queued" })]);
  });

  it("Dev of a chat extraction starts a dev run on the issue", async () => {
    const { client } = await setup();
    const { run } = await chatWithAgent(client);
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(recorded.id, { then: "dev" });
    const linked = await client.extractions.link(recorded.id, { issue: "WT-9" });
    expect((await client.watches.get(linked.startedWatchId!)).runs[0]).toMatchObject({ kind: "dev" });
  });

  it("Fix here is not available on a chat extraction: 409", async () => {
    const { call, client } = await setup();
    const { run } = await chatWithAgent(client);
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    expect(await call("POST", `/extractions/${recorded.id}/fix-here`)).toEqual({
      status: 409,
      body: { error: "a chat is read-only: file the extraction" },
    });
  });
});

describe("POST /runs/claim and the chat runs", () => {
  it("gives a claim with chat=true the oldest queued chat run of the team, and no other run", async () => {
    const { call, client } = await setup();
    const watchRun = await startRun(client, "WT-1");
    expect(await client.runs.claim({ team: "WT", chat: true })).toBeNull();
    const first = await client.chats.start({ prompt: "Look" });
    const second = await client.chats.start({ prompt: "Look again" });
    expect(await client.runs.claim({ team: "WT", chat: true })).toMatchObject({ id: first.run.id, status: "running" });
    expect(await client.runs.claim({ team: "WT", chat: true })).toMatchObject({ id: second.run.id });
    expect(await call("POST", "/runs/claim?team=WT&chat=true")).toEqual({ status: 204, body: null });
    expect((await client.runs.get(watchRun.id)).status).toBe("queued");
    expect((await call("POST", "/runs/claim?team=WT&chat=yes")).status).toBe(400);
  });

  it("gives no chat run to a claim of the runner without chat, also with forced=true", async () => {
    const { client } = await setup();
    const { run } = await client.chats.start({ prompt: "Look" });
    await client.runs.startNow(run.id);
    expect(await client.runs.claim({ team: "WT", forced: true })).toBeNull();
    expect(await client.runs.claim({ team: "WT" })).toBeNull();
    const watchRun = await startRun(client, "WT-1");
    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: watchRun.id });
    expect((await client.runs.get(run.id)).status).toBe("queued");
  });
});

describe("the runner of a team and the chats of the team", () => {
  it("claims the chat runs of the team, lists them by team and lists their wakeups", async () => {
    const { client } = await setup();
    await report(client, "NS");
    const ns = await client.chats.start({ prompt: "Look", team: "NS" });
    const wt = await client.chats.start({ prompt: "Look" });
    expect(await client.runs.claim({ team: "WT", chat: true })).toMatchObject({ id: wt.run.id, chatId: wt.chat.id });
    expect(await client.runs.claim({ team: "WT", chat: true })).toBeNull();
    expect(await client.runs.claim({ team: "NS", chat: true })).toMatchObject({ id: ns.run.id });
    expect((await client.runs.list({ team: "NS" })).map((r) => r.id)).toEqual([ns.run.id]);
    expect((await client.runs.list({ team: "WT" })).map((r) => r.id)).toEqual([wt.run.id]);
    for (const { chat, run } of [ns, wt]) {
      await client.runs.update(run.id, { sdkSessionId: "s" });
      await client.runs.update(run.id, { status: "done" });
      await client.chats.send(chat.id, { text: "Go on" });
    }
    expect((await client.wakeups.pending({ team: "NS" })).map((w) => w.runId)).toEqual([ns.run.id]);
    expect((await client.wakeups.pending({ team: "WT" })).map((w) => w.runId)).toEqual([wt.run.id]);
  });

  it("allows one active run in a chat", async () => {
    const { client, db } = await setup();
    const { chat } = await client.chats.start({ prompt: "Look" });
    const { runs } = await import("../src/db/schema.ts");
    const at = new Date().toISOString();
    await expect(
      db.insert(runs).values({ id: "second", chatId: chat.id, kind: "chat", status: "queued", createdAt: at, updatedAt: at, statusAt: at }),
    ).rejects.toThrow();
  });
});
