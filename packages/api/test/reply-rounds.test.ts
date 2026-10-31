import { describe, expect, it, vi } from "vitest";
import type { CreateReplyRound } from "@watchtower/contract";
import { agentRun, setup } from "./helpers.ts";

const roundInput = (replies: CreateReplyRound["replies"] = [reply("B1"), reply("N1")]): CreateReplyRound => ({
  repo: "buzdyk/rental-ledger",
  pr: 7,
  headSha: "abc1234",
  pushSha: "def5678",
  replies,
});

function reply(label: string, more: Partial<CreateReplyRound["replies"][number]> = {}) {
  return { threadId: `PRRT_${label}`, pr: 7, path: "src/a.ts", label, triage: "fix" as const, body: `Fixed ${label}.`, ...more };
}

// An answer run with a draft round on its watch.
async function withRound(replies?: CreateReplyRound["replies"]) {
  const ctx = await setup();
  const run = await agentRun(ctx.client);
  const round = await ctx.client.runs.saveReplyRound(run.id, roundInput(replies));
  return { ...ctx, run, round };
}

describe("reply rounds", () => {
  it("saves a draft round of the watch of the run, with its replies in order", async () => {
    const { call, run, round } = await withRound();
    expect(round).toMatchObject({
      watchId: run.watchId,
      runId: run.id,
      repo: "buzdyk/rental-ledger",
      pr: 7,
      headSha: "abc1234",
      pushSha: "def5678",
      status: "draft",
      error: null,
    });
    expect(round.replies.map((r) => r.label)).toEqual(["B1", "N1"]);
    expect(round.replies[0]).toMatchObject({ roundId: round.id, threadId: "PRRT_B1", resolve: false, dropped: false, postedAt: null });
    expect((await call("GET", `/watches/${run.watchId}/reply-rounds`)).body).toEqual([round]);
  });

  it("returns 404 for an unknown run, watch, reply and round", async () => {
    const { call } = await setup();
    expect((await call("POST", "/runs/missing/reply-rounds", roundInput())).status).toBe(404);
    expect((await call("GET", "/watches/missing/reply-rounds")).status).toBe(404);
    expect((await call("PATCH", "/replies/missing", { dropped: true })).status).toBe(404);
    expect((await call("POST", "/reply-rounds/missing/send")).status).toBe(404);
    expect((await call("PATCH", "/reply-rounds/missing", { status: "sent" })).status).toBe(404);
  });

  it.each(["draft", "failed"] as const)("supersedes the %s round of the watch with a new draft, newest first", async (status) => {
    const { client, run, round } = await withRound();
    if (status === "failed") {
      await client.replyRounds.send(round.id);
      await client.replyRounds.finish(round.id, { status: "failed", error: "GitHub said 502" });
    }
    const next = await client.runs.saveReplyRound(run.id, roundInput([reply("B2")]));
    expect(next.status).toBe("draft");
    const list = await client.watches.replyRounds(run.watchId);
    expect(list.map((r) => [r.id, r.status])).toEqual([
      [next.id, "draft"],
      [round.id, "superseded"],
    ]);
  });

  it("keeps a sending or sent round when a new round comes", async () => {
    const { client, run, round } = await withRound();
    await client.replyRounds.send(round.id);
    await client.runs.saveReplyRound(run.id, roundInput());
    expect((await client.watches.replyRounds(run.watchId))[1]!.status).toBe("sending");
  });

  it("returns 400 for a reply with an empty body that does not resolve, and takes it with resolve", async () => {
    const { call, run } = await withRound();
    const bad = await call("POST", `/runs/${run.id}/reply-rounds`, roundInput([reply("N1", { body: "" })]));
    expect(bad.status).toBe(400);
    expect(bad.body.issues[0].path).toBe("replies.0.body");
    const nit = await call("POST", `/runs/${run.id}/reply-rounds`, roundInput([reply("N1", { body: "", resolve: true })]));
    expect(nit.status).toBe(201);
    expect(nit.body.replies[0]).toMatchObject({ body: "", resolve: true });
    expect((await call("POST", `/runs/${run.id}/reply-rounds`, roundInput([]))).status).toBe(400);
  });

  it.each(["draft", "failed"] as const)("changes a reply of a %s round that is not posted", async (status) => {
    const { client, round } = await withRound();
    if (status === "failed") {
      await client.replyRounds.send(round.id);
      await client.replyRounds.finish(round.id, { status: "failed", error: "GitHub said 502" });
    }
    const [first] = round.replies;
    expect(await client.replies.update(first!.id, { body: "Fixed in abc1234." })).toEqual({ ...first, body: "Fixed in abc1234." });
    expect(await client.replies.update(first!.id, { dropped: true })).toMatchObject({ body: "Fixed in abc1234.", dropped: true });
  });

  it("returns 400 for an empty body on a reply that does not resolve", async () => {
    const { call, round } = await withRound();
    expect((await call("PATCH", `/replies/${round.replies[0]!.id}`, { body: " " })).status).toBe(400);
  });

  it("returns 409 for a change to a reply of a sending, sent or superseded round, or to a posted reply", async () => {
    const { call, client, run, round } = await withRound();
    const [b1, n1] = round.replies;
    await client.replyRounds.send(round.id);
    expect((await call("PATCH", `/replies/${b1!.id}`, { body: "Other." })).status).toBe(409);
    await client.replyRounds.finish(round.id, { status: "failed", error: "GitHub said 502", posted: [b1!.id] });
    expect((await call("PATCH", `/replies/${b1!.id}`, { body: "Other." })).status).toBe(409);
    expect((await call("PATCH", `/replies/${n1!.id}`, { body: "Other." })).status).toBe(200);
    await client.replyRounds.send(round.id);
    await client.replyRounds.finish(round.id, { status: "sent", posted: [n1!.id] });
    expect((await call("PATCH", `/replies/${n1!.id}`, { body: "Again." })).status).toBe(409);

    const next = await client.runs.saveReplyRound(run.id, roundInput());
    await client.runs.saveReplyRound(run.id, roundInput());
    expect((await call("PATCH", `/replies/${next.replies[0]!.id}`, { dropped: true })).status).toBe(409);
  });

  it.each(["draft", "failed"] as const)("sends a %s round: sending, no error, and one send-replies wakeup", async (status) => {
    const { client, run, round } = await withRound();
    if (status === "failed") {
      await client.replyRounds.send(round.id);
      await client.replyRounds.finish(round.id, { status: "failed", error: "GitHub said 502" });
      for (const w of await client.wakeups.pending()) await client.wakeups.ack(w.id);
    }
    const sent = await client.replyRounds.send(round.id);
    expect(sent).toMatchObject({ id: round.id, status: "sending", error: null });
    const wakeups = (await client.wakeups.pending()).filter((w) => w.reason === "send-replies");
    expect(wakeups).toEqual([expect.objectContaining({ runId: run.id, refId: round.id, then: null, dueAt: null })]);
  });

  it.each(["sending", "sent", "superseded"] as const)("returns 409 for a send of a %s round", async (status) => {
    const { call, client, run, round } = await withRound();
    if (status === "superseded") await client.runs.saveReplyRound(run.id, roundInput());
    else await client.replyRounds.send(round.id);
    if (status === "sent") await client.replyRounds.finish(round.id, { status: "sent" });
    expect((await call("POST", `/reply-rounds/${round.id}/send`)).status).toBe(409);
    expect((await client.wakeups.pending()).filter((w) => w.reason === "send-replies")).toHaveLength(status === "superseded" ? 0 : 1);
  });

  it("returns 400 for a send where each reply that is not posted is dropped", async () => {
    const { call, client, round } = await withRound();
    const [b1, n1] = round.replies;
    await client.replies.update(n1!.id, { dropped: true });
    await client.replyRounds.send(round.id);
    await client.replyRounds.finish(round.id, { status: "failed", error: "GitHub said 502", posted: [b1!.id] });
    const res = await call("POST", `/reply-rounds/${round.id}/send`);
    expect(res).toEqual({ status: 400, body: { error: "No reply to send." } });
    expect((await client.watches.replyRounds(round.watchId))[0]!.status).toBe("failed");
  });

  it("keeps the replies of a failed round, and sets postedAt on the posted ones only", async () => {
    const { client, round } = await withRound();
    const [b1, n1] = round.replies;
    await client.replyRounds.send(round.id);
    const failed = await client.replyRounds.finish(round.id, { status: "failed", error: "GitHub said 502", posted: [b1!.id] });
    expect(failed).toMatchObject({ status: "failed", error: "GitHub said 502" });
    expect(failed.replies.map((r) => r.id)).toEqual([b1!.id, n1!.id]);
    expect(failed.replies[0]!.postedAt).not.toBeNull();
    expect(failed.replies[1]!.postedAt).toBeNull();

    // A send clears the error. A second post of a reply keeps its first postedAt.
    expect((await client.replyRounds.send(round.id)).error).toBeNull();
    const sent = await client.replyRounds.finish(round.id, { status: "sent", posted: [b1!.id, n1!.id] });
    expect(sent.status).toBe("sent");
    expect(sent.replies[0]!.postedAt).toBe(failed.replies[0]!.postedAt);
    expect(sent.replies[1]!.postedAt).not.toBeNull();
  });

  it("returns 409 for the end of a send of a round that is not sending, and 400 for a reply of another round", async () => {
    const { call, client, run, round } = await withRound();
    expect((await call("PATCH", `/reply-rounds/${round.id}`, { status: "sent" })).status).toBe(409);
    const other = await client.runs.saveReplyRound(run.id, roundInput());
    await client.replyRounds.send(other.id);
    expect((await call("PATCH", `/reply-rounds/${other.id}`, { status: "sent", posted: [round.replies[0]!.id] })).status).toBe(400);
    expect((await client.watches.replyRounds(run.watchId))[0]!.status).toBe("sending");
  });

  it("sends a change of reply_rounds and replies for each change of a round", async () => {
    const { changes, client, run } = await setup().then(async (ctx) => ({ ...ctx, run: await agentRun(ctx.client) }));
    const topics = new Set<string>();
    changes.subscribe({ change: (topic) => topics.add(topic), ready: () => {}, end: () => {} });
    const round = await client.runs.saveReplyRound(run.id, roundInput());
    await vi.waitFor(() => expect([...topics]).toEqual(expect.arrayContaining(["reply_rounds", "replies"])));
    topics.clear();
    await client.replies.update(round.replies[0]!.id, { dropped: true });
    await vi.waitFor(() => expect(topics).toContain("replies"));
    await client.replyRounds.send(round.id);
    await vi.waitFor(() => expect(topics).toContain("reply_rounds"));
  });
});
