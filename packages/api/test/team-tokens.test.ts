import { createHash } from "node:crypto";
import { readTeamToken } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { releases, replies, replyRounds, sightings, teamTokens, wakeups } from "../src/db/schema.ts";
import { agentRun, asHandoff, decisionInput, findingInput, questionInput, reviewInput, setup } from "./helpers.ts";

// A store and a token of team NS, made with the global token.
async function withToken(options: Parameters<typeof setup>[0] = {}) {
  const ctx = await setup(options);
  const made = await ctx.call("POST", "/team-tokens", { team: "NS" });
  expect(made.status).toBe(201);
  return { ...ctx, made: made.body, token: made.body.token as string };
}

const forTeam = (team: string) => ({ status: 403, body: { error: `the token is for team ${team}` } });

describe("team tokens", () => {
  it("makes a token that carries only the team, and keeps no token in the store", async () => {
    const { db, made, token } = await withToken();
    expect(made).toEqual({ id: expect.any(String), team: "NS", repo: null, createdAt: expect.any(String), revokedAt: null, token });
    expect(token).toMatch(/^wtp\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(readTeamToken(token)).toEqual({ team: "NS" });

    const rows = await db.select().from(teamTokens);
    expect(rows).toEqual([expect.objectContaining({ id: made.id, tokenHash: createHash("sha256").update(token).digest("hex") })]);
    const secret = token.split(".")[2]!;
    const raw = await db.$client.query("SELECT * FROM team_tokens");
    const stored = JSON.stringify(raw.rows);
    expect(stored).not.toContain(token);
    expect(stored).not.toContain(secret);
  });

  it("lists the tokens newest first, with no token", async () => {
    const { call, made } = await withToken();
    const second = await call("POST", "/team-tokens", { team: "WT" });
    const list = await call("GET", "/team-tokens");
    expect(list.status).toBe(200);
    expect(list.body.map((t: { id: string }) => t.id)).toEqual([second.body.id, made.id]);
    for (const row of list.body) expect(Object.keys(row).sort()).toEqual(["createdAt", "id", "repo", "revokedAt", "team"]);
  });

  it("refuses a team that is not a key, and drops the repo of an older client", async () => {
    const { call } = await setup();
    expect((await call("POST", "/team-tokens", { team: "ns" })).status).toBe(400);
    const old = await call("POST", "/team-tokens", { team: "NS", repo: "o/r" });
    expect(old.status).toBe(201);
    expect(old.body.repo).toBeNull();
    expect(readTeamToken(old.body.token)).toEqual({ team: "NS" });
  });

  it("passes a stored token from before the team-only tokens, with its repo", async () => {
    const { call, db } = await setup();
    const payload = Buffer.from(JSON.stringify({ v: 1, team: "NS", repo: "o/r" })).toString("base64url");
    const token = `wtp.${payload}.${"a".repeat(43)}`;
    const hash = createHash("sha256").update(token).digest("hex");
    await db.insert(teamTokens).values({ id: crypto.randomUUID(), team: "NS", repo: "o/r", tokenHash: hash, createdAt: new Date().toISOString(), revokedAt: null });
    expect(await call("GET", "/token", undefined, token)).toEqual({ status: 200, body: { team: "NS" } });
    expect((await call("GET", "/team-tokens")).body[0].repo).toBe("o/r");
  });

  it("revokes a token: a second revoke gives the same row, and an unknown id gives 404", async () => {
    const { call, made } = await withToken();
    const first = await call("DELETE", `/team-tokens/${made.id}`);
    expect(first).toEqual({ status: 200, body: { ...made, token: undefined, revokedAt: expect.any(String) } });
    expect(await call("DELETE", `/team-tokens/${made.id}`)).toEqual(first);
    expect((await call("DELETE", "/team-tokens/00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("passes the global token as before, and each request when the api has no token", async () => {
    const { call } = await setup();
    expect((await call("GET", "/runs?team=WT")).status).toBe(200);
    expect((await call("POST", "/runs/claim?team=NS")).status).toBe(204);
    const open = await setup({ token: "" });
    expect((await open.call("GET", "/runs?team=NS", undefined, null)).status).toBe(200);
    expect((await open.call("POST", "/team-tokens", { team: "NS" }, null)).status).toBe(201);
  });

  it("passes a stored team token that is not revoked, with the team of the token", async () => {
    const { call, token } = await withToken();
    expect(await call("GET", "/token", undefined, token)).toEqual({ status: 200, body: { team: "NS" } });
    expect((await call("POST", "/runs/claim?team=NS", undefined, token)).status).toBe(204);
    expect((await call("GET", "/runs", undefined, token)).status).toBe(200);
  });

  it("lists only the runs of the team of the token on GET /runs with no team", async () => {
    const { call, client, token } = await withToken();
    const run = await agentRun(client, "WT-1");
    expect(await call("GET", "/runs", undefined, token)).toEqual({ status: 200, body: [] });
    expect((await call("GET", "/runs")).body.map((r: { id: string }) => r.id)).toEqual([run.id]);
  });

  it("refuses a revoked token, a token that is not stored, and a token with a changed payload", async () => {
    const { call, made, token } = await withToken();
    const [, , secret] = token.split(".");
    const payload = Buffer.from(JSON.stringify({ v: 1, team: "WT", repo: "buzdyk/nest-scout" })).toString("base64url");
    const unauthorized = { status: 401, body: { error: "unauthorized" } };
    expect(await call("GET", "/token", undefined, `wtp.${payload}.${secret}`)).toEqual(unauthorized);
    const other = (await setup()).call;
    const stranger = (await other("POST", "/team-tokens", { team: "NS" })).body.token;
    expect(await call("GET", "/token", undefined, stranger)).toEqual(unauthorized);
    await call("DELETE", `/team-tokens/${made.id}`);
    expect(await call("POST", "/runs/claim?team=NS", undefined, token)).toEqual(unauthorized);
  });

  it("refuses a revoked token, a token that is not stored, and a token with a changed payload, also when the api has no global token", async () => {
    const { call, made, token } = await withToken({ token: "" });
    const unauthorized = { status: 401, body: { error: "unauthorized" } };
    const [, , secret] = token.split(".");
    const payload = Buffer.from(JSON.stringify({ v: 1, team: "WT", repo: "buzdyk/nest-scout" })).toString("base64url");
    expect(await call("GET", "/token", undefined, `wtp.${payload}.${secret}`)).toEqual(unauthorized);
    const other = (await setup({ token: "" })).call;
    const stranger = (await other("POST", "/team-tokens", { team: "NS" }, null)).body.token;
    expect(await call("GET", "/token", undefined, stranger)).toEqual(unauthorized);
    expect((await call("GET", "/token", undefined, token)).status).toBe(200);
    await call("DELETE", `/team-tokens/${made.id}`, undefined, null);
    expect(await call("GET", "/token", undefined, token)).toEqual(unauthorized);
  });

  it("reads another team on a list of the web app, where the team query is only a filter", async () => {
    const { call, client, token } = await withToken();
    const run = await agentRun(client, "WT-1");
    const question = await client.questions.create(questionInput(run.id));
    const res = await call("GET", "/questions?team=WT", undefined, token);
    expect(res.status).toBe(200);
    expect(res.body.map((q: { id: string }) => q.id)).toEqual([question.id]);
    for (const path of ["/sightings", "/questions", "/extractions", "/asks", "/in-progress", "/watches", "/done", "/chats", "/feed", "/issues"]) {
      expect((await call("GET", `${path}?team=WT`, undefined, token)).status, path).toBe(200);
    }
    expect(await call("GET", "/runs?team=WT", undefined, token)).toEqual(forTeam("NS"));
  });

  it("gives 403 on a route of another team, for a team in the query and in the body", async () => {
    const { call, token } = await withToken();
    const report = { claimStop: null, usageLimit: null };
    for (const [method, path, body] of [
      ["PUT", "/runner?team=WT", report],
      ["GET", "/runner?team=WT"],
      ["PUT", "/runner/lease?team=WT", { runner: "00000000-0000-4000-8000-000000000001" }],
      ["DELETE", "/runner/lease?team=WT", { runner: "00000000-0000-4000-8000-000000000001" }],
      ["PUT", "/runner/drain?team=WT", {}],
      ["DELETE", "/runner/drain?team=WT"],
      ["PUT", "/supervisor?team=WT", { pid: 1 }],
      ["PUT", "/checkout?team=WT", {}],
      ["GET", "/checkout?team=WT"],
      ["PUT", "/disk?team=WT", {}],
      ["GET", "/disk?team=WT"],
      ["PUT", "/stacks?team=WT", {}],
      ["GET", "/stacks?team=WT"],
      ["POST", "/runs/claim?team=WT"],
      ["GET", "/runs?team=WT"],
      ["GET", "/wakeups?team=WT"],
      ["GET", "/issues/cursor?team=WT"],
      ["PUT", "/issues/blockers?team=WT", []],
      ["POST", "/issues/sync?team=WT", {}],
      ["GET", "/issues/sync?team=WT"],
      ["GET", "/extractions/hints/pending?question=q&team=WT"],
      ["GET", "/runner/chat-titles/pending?team=WT"],
      ["POST", "/watches", { issue: "WT-1" }],
      ["POST", "/chats", { prompt: "Look", team: "WT" }],
      ["POST", "/ops", { action: "runner", team: "WT" }],
      ["GET", "/ops?team=WT"],
    ] as const) {
      expect([method, path, await call(method, path, body, token)]).toEqual([method, path, forTeam("NS")]);
    }
  });

  it("gives the team of the token to a route that takes a team, when the request has none", async () => {
    const { call, token } = await withToken();
    expect((await call("PUT", "/runner", { claimStop: null, usageLimit: null }, token)).status).toBe(200);
    expect((await call("GET", "/runner?team=WT")).body.report).toBeNull();
    expect((await call("GET", "/runner?team=NS")).body.report).not.toBeNull();
    expect(await call("GET", "/runner", undefined, token)).toEqual(await call("GET", "/runner?team=NS"));
    expect((await call("GET", "/runner")).status).toBe(400);
    expect((await call("POST", "/runs/claim", undefined, token)).status).toBe(204);
    const chat = await call("POST", "/chats", { prompt: "Look" }, token);
    expect(chat.status).toBe(201);
    expect(chat.body.chat.team).toBe("NS");
  });

  it("gives 403 to a team token on /team-tokens: only the global token makes and revokes tokens", async () => {
    const { call, made, token } = await withToken();
    const only = { status: 403, body: { error: "only the global token makes and revokes tokens" } };
    expect(await call("POST", "/team-tokens", { team: "NS" }, token)).toEqual(only);
    expect(await call("GET", "/team-tokens", undefined, token)).toEqual(only);
    expect(await call("DELETE", `/team-tokens/${made.id}`, undefined, token)).toEqual(only);
  });

  it("gives null on GET /token for the global token", async () => {
    const { call } = await setup();
    expect(await call("GET", "/token")).toEqual({ status: 200, body: { team: null } });
  });

  it("serves /health with no token", async () => {
    const { call } = await withToken();
    expect((await call("GET", "/health", undefined, null)).status).toBe(200);
  });

  it("has the client calls", async () => {
    const { client } = await setup();
    const made = await client.teamTokens.create({ team: "NS" });
    expect(readTeamToken(made.token)).toEqual({ team: "NS" });
    expect(await client.teamTokens.list()).toEqual([{ ...made, token: undefined }].map(({ token: _, ...t }) => t));
    expect((await client.teamTokens.revoke(made.id)).revokedAt).not.toBeNull();
    expect(await client.token.self()).toEqual({ team: null });
  });
});

// The rows of each kind of the routes by ID, all of team WT, and an NS run. A row with no route that makes it goes
// straight into the store. A draft needs no row: its team is the team of its root key.
async function rowsOfWt(ctx: Awaited<ReturnType<typeof withToken>>) {
  const { client, db } = ctx;
  await ctx.call("PUT", "/runner?team=NS", { claimStop: null, usageLimit: null });
  const run = await agentRun(client, "WT-1");
  const nsRun = await agentRun(client, "NS-1");
  const chat = (await client.chats.start({ prompt: "Look" })).chat;
  const question = await client.questions.create({ ...questionInput(run.id), toolCallId: "wt-question" });
  const ask = await client.asks.record({ runId: run.id, title: "Set a token", body: "Put it in .env." });
  const check = await client.checks.record({ runId: run.id, title: "Check the page", body: "It loads." });
  const extraction = await client.extractions.record({ runId: run.id, title: "Later", team: "WT" });
  const review = await client.reviews.create(reviewInput((await asHandoff(db, run)).id));
  const finding = await client.reviews.addFinding(review.id, { ...findingInput("B1"), severity: "blocking" });
  const at = new Date().toISOString();
  const [wakeup] = await db.insert(wakeups).values({ id: crypto.randomUUID(), runId: run.id, reason: "question-answered", refId: question.id, createdAt: at }).returning();
  const [release] = await db.insert(releases).values({ id: crypto.randomUUID(), runId: run.id, status: "running", prs: [], startedAt: at }).returning();
  const [round] = await db
    .insert(replyRounds)
    .values({ id: crypto.randomUUID(), watchId: run.watchId!, runId: run.id, repo: "o/r", pr: 1, headSha: "a", pushSha: "b", status: "draft", createdAt: at })
    .returning();
  const [reply] = await db
    .insert(replies)
    .values({ id: crypto.randomUUID(), roundId: round!.id, threadId: "t", pr: 1, triage: "answer", body: "Done.", resolve: false })
    .returning();
  const [sighting] = await db.insert(sightings).values({ id: crypto.randomUUID(), issue: "WT-7", status: "open", createdAt: at }).returning();
  return { run, nsRun, chat, question, ask, check, extraction, review, finding, wakeup: wakeup!, release: release!, round: round!, reply: reply!, sighting: sighting! };
}

// Each row of the store, to show that a refused request changed nothing.
async function dump(db: Awaited<ReturnType<typeof setup>>["db"]) {
  const tables = await db.$client.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename");
  const out: Record<string, unknown> = {};
  for (const { tablename } of tables.rows) {
    if (tablename === "activity" || tablename.startsWith("__")) continue;
    out[tablename] = (await db.$client.query(`SELECT * FROM "${tablename}" ORDER BY 1`)).rows;
  }
  return out;
}

describe("team tokens on the routes by ID", () => {
  it("gives 403 on a route by ID of each row kind of another team, and changes nothing", async () => {
    const ctx = await withToken();
    const { call, db, token } = ctx;
    const r = await rowsOfWt(ctx);
    const before = await dump(db);
    for (const [method, path, body] of [
      ["PATCH", `/runs/${r.run.id}`, { status: "done" }],
      ["GET", `/runs/${r.run.id}`],
      ["POST", `/watches/${r.run.watchId}/done`, {}],
      ["POST", `/chats/${r.chat.id}/close`, {}],
      ["POST", `/questions/${r.question.id}/answer`, { optionKey: "a" }],
      ["POST", `/wakeups/${r.wakeup.id}/ack`, {}],
      ["POST", `/asks/${r.ask.id}/dismiss`, {}],
      ["POST", `/checks/${r.check.id}/result`, { runId: r.nsRun.id, status: "passed", body: "ok" }],
      ["PUT", `/releases/${r.release.id}/publish`, {}],
      ["POST", `/reply-rounds/${r.round.id}/send`, {}],
      ["PATCH", `/replies/${r.reply.id}`, { body: "Changed." }],
      ["POST", `/reviews/${r.review.id}/close`, { coversSha: "c" }],
      ["POST", `/findings/${r.finding.id}/answers`, { authorRunId: r.nsRun.id, triage: "answer", body: "No." }],
      ["POST", `/extractions/${r.extraction.id}/drop`, {}],
      ["POST", `/sightings/${r.sighting.id}/decision`, { decision: "dismissed" }],
      ["GET", "/drafts/WT-1"],
      ["POST", "/drafts/WT-2", { runId: r.nsRun.id, members: [{ key: "WT-2", title: "Root", parent: null }] }],
    ] as const) {
      expect([method, path, await call(method, path, body, token)]).toEqual([method, path, forTeam("NS")]);
    }
    expect(await dump(db)).toEqual(before);
  });

  it("acts as before on a row of the team of the token, and gives 404 for an unknown ID", async () => {
    const ctx = await withToken();
    const { call, token } = ctx;
    const { nsRun } = await rowsOfWt(ctx);
    expect(await call("GET", `/runs/${nsRun.id}`, undefined, token)).toEqual(await call("GET", `/runs/${nsRun.id}`));
    expect((await call("GET", `/watches/${nsRun.watchId}`, undefined, token)).status).toBe(200);
    const question = await call("POST", "/questions", questionInput(nsRun.id), token);
    expect(question.status).toBe(201);
    expect((await call("GET", `/questions/${question.body.id}`, undefined, token)).status).toBe(200);
    expect((await call("POST", "/runs/claim", undefined, token)).status).toBe(204);
    const unknown = "00000000-0000-4000-8000-000000000009";
    for (const path of [`/runs/${unknown}`, `/watches/${unknown}`, `/questions/${unknown}`, `/extractions/${unknown}`]) {
      expect([path, (await call("GET", path, undefined, token)).status]).toEqual([path, 404]);
    }
  });

  it("gives 403 to a run ID in the body of a run of another team, and writes no row", async () => {
    const ctx = await withToken();
    const { call, db, token } = ctx;
    const { run } = await rowsOfWt(ctx);
    const before = await dump(db);
    const search = { question: "Which?", status: "failed", summary: null, sources: [], queries: ["q"], fetched: [], error: "No page." };
    for (const [path, body] of [
      ["/questions", questionInput(run.id)],
      ["/questions/decisions", decisionInput(run.id)],
      ["/asks", { runId: run.id, title: "Set a token", body: "Put it in .env." }],
      ["/checks", { runId: run.id, title: "Check the page", body: "It loads." }],
      ["/extractions", { runId: run.id, title: "Later", team: "NS" }],
      ["/searches", { runId: run.id, ...search }],
      ["/reviews", reviewInput(run.id)],
    ] as const) {
      expect([path, await call("POST", path, body, token)]).toEqual([path, forTeam("NS")]);
    }
    expect(await dump(db)).toEqual(before);
  });

  it("gives 403 to a repeat of a tool call of another team", async () => {
    const ctx = await withToken();
    const { call, token } = ctx;
    const { nsRun } = await rowsOfWt(ctx);
    expect(await call("POST", "/questions", { ...questionInput(nsRun.id), toolCallId: "wt-question" }, token)).toEqual(forTeam("NS"));
  });

  it("passes an extraction of an NS run with target WT for an NS token and a WT token, and gives 403 for a third team", async () => {
    const ctx = await withToken();
    const { call, client } = ctx;
    const { nsRun } = await rowsOfWt(ctx);
    const extraction = await client.extractions.record({ runId: nsRun.id, title: "Later", team: "WT" });
    const wt = (await call("POST", "/team-tokens", { team: "WT" })).body.token;
    const xy = (await call("POST", "/team-tokens", { team: "XY" })).body.token;
    const path = `/extractions/${extraction.id}`;
    expect(await call("GET", path, undefined, ctx.token)).toEqual(await call("GET", path));
    expect(await call("GET", path, undefined, wt)).toEqual(await call("GET", path));
    expect(await call("GET", path, undefined, xy)).toEqual(forTeam("XY"));
    expect(await call("POST", `${path}/drop`, {}, xy)).toEqual(forTeam("XY"));
    expect((await call("POST", `${path}/drop`, {}, wt)).status).toBe(200);
  });
});
