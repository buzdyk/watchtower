import { describe, expect, it, vi } from "vitest";
import type { Client, CreateReplyRound, FinishReplyRound, ReplyRound } from "@watchtower/contract";
import { agentRun, setup } from "./helpers.ts";

const HEAD_SHA = "abc1234abc1234abc1234abc1234abc1234abc12";
const PUSH_SHA = "def5678def5678def5678def5678def5678def56";

const roundInput = (replies: CreateReplyRound["replies"] = [reply("B1"), reply("N1")]): CreateReplyRound => ({
  repo: "buzdyk/rental-ledger",
  pr: 7,
  headSha: HEAD_SHA,
  pushSha: PUSH_SHA,
  replies,
});

function reply(label: string, more: Partial<CreateReplyRound["replies"][number]> = {}) {
  return { threadId: `PRRT_${label}`, pr: 7, path: "src/a.ts", label, triage: "fix" as const, body: `Fixed ${label}.`, ...more };
}

// The pending send-replies wakeup of the round.
async function sendWakeup(client: Client, roundId: string) {
  const wakeup = (await client.wakeups.pending({ team: "WT" })).find((w) => w.reason === "send-replies" && w.refId === roundId);
  if (!wakeup) throw new Error(`no pending send-replies wakeup for ${roundId}`);
  return wakeup;
}

// The runner ends the send of the round with its pending send-replies wakeup.
async function finish(client: Client, roundId: string, input: Omit<FinishReplyRound, "wakeupId">) {
  return client.replyRounds.finish(roundId, { ...input, wakeupId: (await sendWakeup(client, roundId)).id });
}

const allOf = (round: ReplyRound) => round.replies.map((r) => r.id);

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
      headSha: HEAD_SHA,
      pushSha: PUSH_SHA,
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
    expect((await call("PATCH", "/reply-rounds/missing", { status: "sent", wakeupId: "w1" })).status).toBe(404);
  });

  it.each(["draft", "failed"] as const)("supersedes the %s round of the watch with a new draft, newest first", async (status) => {
    const { client, run, round } = await withRound();
    if (status === "failed") {
      await client.replyRounds.send(round.id);
      await finish(client, round.id, { status: "failed", error: "GitHub said 502" });
    }
    const next = await client.runs.saveReplyRound(run.id, roundInput([reply("B2")]));
    expect(next.status).toBe("draft");
    const list = await client.watches.replyRounds(run.watchId!);
    expect(list.map((r) => [r.id, r.status])).toEqual([
      [next.id, "draft"],
      [round.id, "superseded"],
    ]);
  });

  it.each(["sending", "sent"] as const)("keeps a %s round when a new round comes", async (status) => {
    const { client, run, round } = await withRound();
    await client.replyRounds.send(round.id);
    if (status === "sent") await finish(client, round.id, { status: "sent", posted: allOf(round) });
    await client.runs.saveReplyRound(run.id, roundInput());
    expect((await client.watches.replyRounds(run.watchId!))[1]!.status).toBe(status);
  });

  it("supersedes a round that fails behind a newer round, and keeps its error and postedAt", async () => {
    const { call, client, run, round } = await withRound();
    const [b1] = round.replies;
    await client.replyRounds.send(round.id);
    const next = await client.runs.saveReplyRound(run.id, roundInput([reply("B2")]));
    const failed = await finish(client, round.id, { status: "failed", error: "GitHub said 502", posted: [b1!.id] });
    expect(failed).toMatchObject({ status: "superseded", error: "GitHub said 502" });
    expect(failed.replies[0]!.postedAt).not.toBeNull();
    const list = await client.watches.replyRounds(run.watchId!);
    expect(list.map((r) => [r.id, r.status])).toEqual([
      [next.id, "draft"],
      [round.id, "superseded"],
    ]);
    expect((await call("POST", `/reply-rounds/${round.id}/send`)).status).toBe(409);
  });

  it("returns 409 for a round of a run that is older than the run of a round of the watch", async () => {
    const { call, client } = await setup();
    const first = await agentRun(client);
    await client.runs.update(first.id, { status: "done" });
    const second = await client.watches.startRun(first.watchId!, { kind: "scoping", prompt: "Scope more." });
    const round = await client.runs.saveReplyRound(second.id, roundInput());
    expect((await call("POST", `/runs/${first.id}/reply-rounds`, roundInput())).status).toBe(409);
    expect((await client.watches.replyRounds(first.watchId!)).map((r) => [r.id, r.status])).toEqual([[round.id, "draft"]]);
  });

  it("returns 409 for a round of an ops run", async () => {
    const { call } = await setup();
    const ops = await call("POST", "/ops", { action: "pull", team: "WT" });
    expect((await call("POST", `/runs/${ops.body.id}/reply-rounds`, roundInput())).status).toBe(409);
  });

  it.each([
    ["two replies to one thread", roundInput([reply("B1"), reply("B2", { threadId: "PRRT_B1" })])],
    ["a thread that is not a review thread", roundInput([reply("B1", { threadId: "T_B1" })])],
    ["an empty path", roundInput([reply("B1", { path: "" })])],
    ["an empty label", roundInput([reply("B1", { label: "" })])],
    ["a blank body that does not resolve", roundInput([reply("B1", { body: "   " })])],
    ["a short pushSha", { ...roundInput(), pushSha: "def5678" }],
  ])("returns 400 for a round with %s", async (_, input) => {
    const { call, run } = await withRound();
    expect((await call("POST", `/runs/${run.id}/reply-rounds`, input)).status).toBe(400);
  });

  it("trims the body of a reply, and stores a blank body that resolves as empty", async () => {
    const { client, run } = await withRound();
    const round = await client.runs.saveReplyRound(run.id, roundInput([reply("B1", { body: "  Fixed.  " }), reply("N1", { body: "   ", resolve: true })]));
    expect(round.replies.map((r) => r.body)).toEqual(["Fixed.", ""]);
    expect((await client.replies.update(round.replies[0]!.id, { body: " Fixed in abc1234. " })).body).toBe("Fixed in abc1234.");
    expect((await client.replies.update(round.replies[1]!.id, { body: "   " })).body).toBe("");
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

  it("returns 400 for a round with a short head sha", async () => {
    const { call, run } = await withRound();
    const bad = await call("POST", `/runs/${run.id}/reply-rounds`, { ...roundInput(), headSha: "abc1234" });
    expect(bad.status).toBe(400);
    expect(bad.body.issues[0].path).toBe("headSha");
  });

  it.each(["draft", "failed"] as const)("changes a reply of a %s round that is not posted", async (status) => {
    const { client, round } = await withRound();
    if (status === "failed") {
      await client.replyRounds.send(round.id);
      await finish(client, round.id, { status: "failed", error: "GitHub said 502" });
    }
    const [first] = round.replies;
    expect(await client.replies.update(first!.id, { body: "Fixed in abc1234." })).toEqual({ ...first, body: "Fixed in abc1234." });
    expect(await client.replies.update(first!.id, { dropped: true })).toMatchObject({ body: "Fixed in abc1234.", dropped: true });
  });

  it("returns 400 for an empty body on a reply that does not resolve", async () => {
    const { call, round } = await withRound();
    expect((await call("PATCH", `/replies/${round.replies[0]!.id}`, { body: " " })).status).toBe(400);
  });

  it("returns 400 for a change of a reply with no body and no dropped", async () => {
    const { call, round } = await withRound();
    expect((await call("PATCH", `/replies/${round.replies[0]!.id}`, {})).status).toBe(400);
  });

  it("returns 409 for a change to a reply of a sending, sent or superseded round, or to a posted reply", async () => {
    const { call, client, run, round } = await withRound();
    const [b1, n1] = round.replies;
    await client.replyRounds.send(round.id);
    expect((await call("PATCH", `/replies/${b1!.id}`, { body: "Other." })).status).toBe(409);
    await finish(client, round.id, { status: "failed", error: "GitHub said 502", posted: [b1!.id] });
    expect((await call("PATCH", `/replies/${b1!.id}`, { body: "Other." })).status).toBe(409);
    expect((await call("PATCH", `/replies/${n1!.id}`, { body: "Other." })).status).toBe(200);
    await client.replyRounds.send(round.id);
    await finish(client, round.id, { status: "sent", posted: [n1!.id] });
    expect((await call("PATCH", `/replies/${n1!.id}`, { body: "Again." })).status).toBe(409);

    const next = await client.runs.saveReplyRound(run.id, roundInput());
    await client.runs.saveReplyRound(run.id, roundInput());
    expect((await call("PATCH", `/replies/${next.replies[0]!.id}`, { dropped: true })).status).toBe(409);
  });

  it.each(["draft", "failed"] as const)("sends a %s round: sending, no error, and one send-replies wakeup", async (status) => {
    const { client, run, round } = await withRound();
    if (status === "failed") {
      await client.replyRounds.send(round.id);
      await finish(client, round.id, { status: "failed", error: "GitHub said 502" });
    }
    const sent = await client.replyRounds.send(round.id);
    expect(sent).toMatchObject({ id: round.id, status: "sending", error: null });
    const wakeups = (await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "send-replies");
    expect(wakeups).toEqual([expect.objectContaining({ runId: run.id, refId: round.id, then: null, dueAt: null })]);
  });

  it.each(["sending", "sent", "superseded"] as const)("returns 409 for a send of a %s round", async (status) => {
    const { call, client, run, round } = await withRound();
    if (status === "superseded") await client.runs.saveReplyRound(run.id, roundInput());
    else await client.replyRounds.send(round.id);
    if (status === "sent") await finish(client, round.id, { status: "sent", posted: allOf(round) });
    expect((await call("POST", `/reply-rounds/${round.id}/send`)).status).toBe(409);
    expect((await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "send-replies")).toHaveLength(status === "sending" ? 1 : 0);
  });

  it("returns 400 for a send where each reply that is not posted is dropped", async () => {
    const { call, client, round } = await withRound();
    const [b1, n1] = round.replies;
    await client.replies.update(n1!.id, { dropped: true });
    await client.replyRounds.send(round.id);
    await finish(client, round.id, { status: "failed", error: "GitHub said 502", posted: [b1!.id] });
    const res = await call("POST", `/reply-rounds/${round.id}/send`);
    expect(res).toEqual({ status: 400, body: { error: "No reply to send." } });
    expect((await client.watches.replyRounds(round.watchId))[0]!.status).toBe("failed");
  });

  it("sends a failed round whose only work left is the resolve of a posted reply", async () => {
    const { client, round } = await withRound([reply("B1", { resolve: true })]);
    const [b1] = round.replies;
    await client.replyRounds.send(round.id);
    await finish(client, round.id, { status: "failed", error: "gh api failed: HTTP 502", posted: [b1!.id] });
    const again = await client.replyRounds.send(round.id);
    expect(again).toMatchObject({ status: "sending", error: null });
    expect(again.replies[0]!.postedAt).not.toBeNull();
    expect((await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "send-replies")).toHaveLength(1);
  });

  it("returns 400 for a send of a failed round whose only reply is posted and has no resolve", async () => {
    const { call, client, round } = await withRound([reply("B1")]);
    await client.replyRounds.send(round.id);
    await finish(client, round.id, { status: "failed", error: "GitHub said 502", posted: allOf(round) });
    const res = await call("POST", `/reply-rounds/${round.id}/send`);
    expect(res).toEqual({ status: 400, body: { error: "No reply to send." } });
    expect((await client.watches.replyRounds(round.watchId))[0]!.status).toBe("failed");
  });

  it("keeps the replies of a failed round, and sets postedAt on the posted ones only", async () => {
    const { client, round } = await withRound();
    const [b1, n1] = round.replies;
    await client.replyRounds.send(round.id);
    const failed = await finish(client, round.id, { status: "failed", error: "GitHub said 502", posted: [b1!.id] });
    expect(failed).toMatchObject({ status: "failed", error: "GitHub said 502" });
    expect(failed.replies.map((r) => r.id)).toEqual([b1!.id, n1!.id]);
    expect(failed.replies[0]!.postedAt).not.toBeNull();
    expect(failed.replies[1]!.postedAt).toBeNull();

    // A send clears the error. A second post of a reply keeps its first postedAt.
    expect((await client.replyRounds.send(round.id)).error).toBeNull();
    const sent = await finish(client, round.id, { status: "sent", posted: [b1!.id, n1!.id] });
    expect(sent.status).toBe("sent");
    expect(sent.replies[0]!.postedAt).toBe(failed.replies[0]!.postedAt);
    expect(sent.replies[1]!.postedAt).not.toBeNull();
  });

  it("returns 409 for the end of a send of a round that is not sending, and 400 for a reply of another round", async () => {
    const { call, client, run, round } = await withRound();
    expect((await call("PATCH", `/reply-rounds/${round.id}`, { status: "sent", wakeupId: "w1" })).status).toBe(409);
    const other = await client.runs.saveReplyRound(run.id, roundInput());
    await client.replyRounds.send(other.id);
    const wakeupId = (await sendWakeup(client, other.id)).id;
    const res = await call("PATCH", `/reply-rounds/${other.id}`, { status: "sent", wakeupId, posted: [round.replies[0]!.id] });
    expect(res.status).toBe(400);
    expect((await client.watches.replyRounds(run.watchId!))[0]!.status).toBe("sending");
  });

  it("acks the send-replies wakeup at the end of a send, and returns 409 for a wakeup that is acked", async () => {
    const { call, client, round } = await withRound();
    await client.replyRounds.send(round.id);
    const first = await sendWakeup(client, round.id);
    await client.replyRounds.finish(round.id, { status: "failed", error: "GitHub said 502", wakeupId: first.id });
    await client.replyRounds.send(round.id);
    const pending = (await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "send-replies");
    expect(pending).toEqual([expect.objectContaining({ refId: round.id })]);
    expect(pending[0]!.id).not.toBe(first.id);
    const res = await call("PATCH", `/reply-rounds/${round.id}`, { status: "sent", wakeupId: first.id, posted: allOf(round) });
    expect(res.status).toBe(409);
    expect((await client.watches.replyRounds(round.watchId))[0]!.status).toBe("sending");
  });

  it("returns 409 for the end of a send with the wakeup of another round", async () => {
    const { call, client, run, round } = await withRound();
    await client.replyRounds.send(round.id);
    const other = await client.runs.saveReplyRound(run.id, roundInput());
    await client.replyRounds.send(other.id);
    const wakeupId = (await sendWakeup(client, other.id)).id;
    expect((await call("PATCH", `/reply-rounds/${round.id}`, { status: "sent", wakeupId, posted: allOf(round) })).status).toBe(409);
    const rounds = await client.watches.replyRounds(run.watchId!);
    expect(rounds.find((r) => r.id === round.id)!.status).toBe("sending");
    expect((await sendWakeup(client, other.id)).id).toBe(wakeupId);
  });

  it("returns 409 for the generic ack of a send-replies wakeup, and keeps it pending for the end of the send", async () => {
    const { call, client, round } = await withRound();
    await client.replyRounds.send(round.id);
    const wakeupId = (await sendWakeup(client, round.id)).id;
    expect((await call("POST", `/wakeups/${wakeupId}/ack`)).status).toBe(409);
    expect((await sendWakeup(client, round.id)).id).toBe(wakeupId);
    expect((await finish(client, round.id, { status: "sent", posted: allOf(round) })).status).toBe("sent");
  });

  it("returns 400 for a sent round with a reply that is not dropped and not posted, and keeps it sending", async () => {
    const { call, client, round } = await withRound();
    const [b1, n1] = round.replies;
    await client.replyRounds.send(round.id);
    const wakeupId = (await sendWakeup(client, round.id)).id;
    const res = await call("PATCH", `/reply-rounds/${round.id}`, { status: "sent", wakeupId, posted: [b1!.id] });
    expect(res.status).toBe(400);
    const [kept] = await client.watches.replyRounds(round.watchId);
    expect(kept).toMatchObject({ status: "sending" });
    expect(kept!.replies.map((r) => r.postedAt)).toEqual([null, null]);
    expect((await sendWakeup(client, round.id)).id).toBe(wakeupId);
    // A dropped reply needs no post.
    await finish(client, round.id, { status: "failed", error: "GitHub said 502" });
    await client.replies.update(n1!.id, { dropped: true });
    await client.replyRounds.send(round.id);
    expect((await finish(client, round.id, { status: "sent", posted: [b1!.id] })).status).toBe("sent");
  });

  it("returns 400 for a failed round with no error, and keeps it sending", async () => {
    const { call, client, round } = await withRound();
    await client.replyRounds.send(round.id);
    const wakeupId = (await sendWakeup(client, round.id)).id;
    expect((await call("PATCH", `/reply-rounds/${round.id}`, { status: "failed", wakeupId })).status).toBe(400);
    expect((await call("PATCH", `/reply-rounds/${round.id}`, { status: "failed", wakeupId, error: " " })).status).toBe(400);
    expect((await client.watches.replyRounds(round.watchId))[0]!.status).toBe("sending");
  });

  it("returns 400 for a posted reply that is dropped, and keeps its postedAt null", async () => {
    const { call, client, round } = await withRound();
    const [, n1] = round.replies;
    await client.replies.update(n1!.id, { dropped: true });
    await client.replyRounds.send(round.id);
    const wakeupId = (await sendWakeup(client, round.id)).id;
    const res = await call("PATCH", `/reply-rounds/${round.id}`, { status: "failed", error: "GitHub said 502", wakeupId, posted: [n1!.id] });
    expect(res.status).toBe(400);
    const [kept] = await client.watches.replyRounds(round.watchId);
    expect(kept).toMatchObject({ status: "sending" });
    expect(kept!.replies[1]!.postedAt).toBeNull();
  });

  it("sets the postedAt of a reply that the runner posted, and keeps the round sending", async () => {
    const { client, round } = await withRound();
    const [b1] = round.replies;
    await client.replyRounds.send(round.id);
    const wakeupId = (await sendWakeup(client, round.id)).id;
    const posted = await client.replyRounds.posted(round.id, { wakeupId, replyId: b1!.id });
    expect(posted).toMatchObject({ id: b1!.id, roundId: round.id, postedAt: expect.any(String) });
    const [kept] = await client.watches.replyRounds(round.watchId);
    expect(kept).toMatchObject({ status: "sending" });
    expect(kept!.replies.map((r) => r.postedAt)).toEqual([posted.postedAt, null]);
    expect((await sendWakeup(client, round.id)).id).toBe(wakeupId);
  });

  it("keeps the first postedAt of a reply that the runner tells is posted two times", async () => {
    const { client, round } = await withRound();
    const [b1] = round.replies;
    await client.replyRounds.send(round.id);
    const wakeupId = (await sendWakeup(client, round.id)).id;
    const first = await client.replyRounds.posted(round.id, { wakeupId, replyId: b1!.id });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const again = await client.replyRounds.posted(round.id, { wakeupId, replyId: b1!.id });
    expect(again.postedAt).toBe(first.postedAt);
  });

  it("ends the send with a posted list that names replies that are already posted, and keeps their postedAt", async () => {
    const { client, round } = await withRound();
    const [b1, n1] = round.replies;
    await client.replyRounds.send(round.id);
    const wakeupId = (await sendWakeup(client, round.id)).id;
    const first = await client.replyRounds.posted(round.id, { wakeupId, replyId: b1!.id });
    const sent = await finish(client, round.id, { status: "sent", posted: [b1!.id, n1!.id] });
    expect(sent.status).toBe("sent");
    expect(sent.replies[0]!.postedAt).toBe(first.postedAt);
    expect(sent.replies[1]!.postedAt).not.toBeNull();
  });

  it.each(["draft", "failed", "sent", "superseded"] as const)("returns 409 for a posted reply of a %s round", async (status) => {
    const { call, client, run, round } = await withRound();
    let wakeupId = "w1";
    if (status !== "draft" && status !== "superseded") {
      await client.replyRounds.send(round.id);
      wakeupId = (await sendWakeup(client, round.id)).id;
      if (status === "failed") await finish(client, round.id, { status: "failed", error: "GitHub said 502" });
      else await finish(client, round.id, { status: "sent", posted: allOf(round) });
    }
    if (status === "superseded") await client.runs.saveReplyRound(run.id, roundInput());
    const before = (await client.watches.replyRounds(run.watchId!)).find((r) => r.id === round.id)!;
    const res = await call("POST", `/reply-rounds/${round.id}/posted`, { wakeupId, replyId: round.replies[0]!.id });
    expect(res.status).toBe(409);
    const after = (await client.watches.replyRounds(run.watchId!)).find((r) => r.id === round.id)!;
    expect(after.replies[0]!.postedAt).toBe(before.replies[0]!.postedAt);
  });

  it("returns 409 for a posted reply with a wakeup that is acked or of another round, and keeps postedAt null", async () => {
    const { call, client, run, round } = await withRound();
    const [b1] = round.replies;
    await client.replyRounds.send(round.id);
    const first = (await sendWakeup(client, round.id)).id;
    await finish(client, round.id, { status: "failed", error: "GitHub said 502" });
    await client.replyRounds.send(round.id);
    expect((await call("POST", `/reply-rounds/${round.id}/posted`, { wakeupId: first, replyId: b1!.id })).status).toBe(409);
    const other = await client.runs.saveReplyRound(run.id, roundInput());
    await client.replyRounds.send(other.id);
    const otherWakeup = (await sendWakeup(client, other.id)).id;
    expect((await call("POST", `/reply-rounds/${round.id}/posted`, { wakeupId: otherWakeup, replyId: b1!.id })).status).toBe(409);
    const kept = (await client.watches.replyRounds(run.watchId!)).find((r) => r.id === round.id)!;
    expect(kept.replies[0]!.postedAt).toBeNull();
  });

  it("returns 400 for a posted reply that is dropped or of another round, and keeps postedAt null", async () => {
    const { call, client, run, round } = await withRound();
    const [, n1] = round.replies;
    await client.replies.update(n1!.id, { dropped: true });
    await client.replyRounds.send(round.id);
    const wakeupId = (await sendWakeup(client, round.id)).id;
    expect((await call("POST", `/reply-rounds/${round.id}/posted`, { wakeupId, replyId: n1!.id })).status).toBe(400);
    const next = await client.runs.saveReplyRound(run.id, roundInput());
    const res = await call("POST", `/reply-rounds/${round.id}/posted`, { wakeupId, replyId: next.replies[0]!.id });
    expect(res).toEqual({ status: 400, body: { error: "the reply is not in the round" } });
    const rounds = await client.watches.replyRounds(run.watchId!);
    expect(rounds.flatMap((r) => r.replies.map((reply) => reply.postedAt))).toEqual([null, null, null, null]);
  });

  it("returns 404 for a posted reply of an unknown round", async () => {
    const { call } = await setup();
    expect((await call("POST", "/reply-rounds/missing/posted", { wakeupId: "w1", replyId: "r1" })).status).toBe(404);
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
    topics.clear();
    const wakeupId = (await sendWakeup(client, round.id)).id;
    topics.clear();
    await client.replyRounds.posted(round.id, { wakeupId, replyId: round.replies[1]!.id });
    await vi.waitFor(() => expect(topics).toContain("replies"));
    topics.clear();
    await finish(client, round.id, { status: "sent", posted: [round.replies[1]!.id] });
    await vi.waitFor(() => expect(topics).toContain("reply_rounds"));
  });
});
