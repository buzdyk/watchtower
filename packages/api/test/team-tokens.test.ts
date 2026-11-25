import { createHash } from "node:crypto";
import { readTeamToken } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { teamTokens } from "../src/db/schema.ts";
import { agentRun, questionInput, setup } from "./helpers.ts";

// A store and a token of team NS, made with the global token.
async function withToken(options: Parameters<typeof setup>[0] = {}) {
  const ctx = await setup(options);
  const made = await ctx.call("POST", "/team-tokens", { team: "NS", repo: "buzdyk/nest-scout" });
  expect(made.status).toBe(201);
  return { ...ctx, made: made.body, token: made.body.token as string };
}

const forTeam = (team: string) => ({ status: 403, body: { error: `the token is for team ${team}` } });

describe("team tokens", () => {
  it("makes a token that carries the team and the repo, and keeps no token in the store", async () => {
    const { db, made, token } = await withToken();
    expect(made).toEqual({ id: expect.any(String), team: "NS", repo: "buzdyk/nest-scout", createdAt: expect.any(String), revokedAt: null, token });
    expect(token).toMatch(/^wtp\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(readTeamToken(token)).toEqual({ team: "NS", repo: "buzdyk/nest-scout" });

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
    const second = await call("POST", "/team-tokens", { team: "WT", repo: "buzdyk/watchtower" });
    const list = await call("GET", "/team-tokens");
    expect(list.status).toBe(200);
    expect(list.body.map((t: { id: string }) => t.id)).toEqual([second.body.id, made.id]);
    for (const row of list.body) expect(Object.keys(row).sort()).toEqual(["createdAt", "id", "repo", "revokedAt", "team"]);
  });

  it("refuses a repo that is not owner/name, and a team that is not a key", async () => {
    const { call } = await setup();
    expect((await call("POST", "/team-tokens", { team: "NS", repo: "nest-scout" })).status).toBe(400);
    expect((await call("POST", "/team-tokens", { team: "ns", repo: "a/b" })).status).toBe(400);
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
    expect((await open.call("POST", "/team-tokens", { team: "NS", repo: "o/r" }, null)).status).toBe(201);
  });

  it("passes a stored team token that is not revoked, with the team of the token", async () => {
    const { call, token } = await withToken();
    expect(await call("GET", "/token", undefined, token)).toEqual({ status: 200, body: { team: "NS", repo: "buzdyk/nest-scout" } });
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
    const stranger = (await other("POST", "/team-tokens", { team: "NS", repo: "buzdyk/nest-scout" })).body.token;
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
    const stranger = (await other("POST", "/team-tokens", { team: "NS", repo: "buzdyk/nest-scout" }, null)).body.token;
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
    expect(await call("POST", "/team-tokens", { team: "NS", repo: "o/r" }, token)).toEqual(only);
    expect(await call("GET", "/team-tokens", undefined, token)).toEqual(only);
    expect(await call("DELETE", `/team-tokens/${made.id}`, undefined, token)).toEqual(only);
  });

  it("gives null and null on GET /token for the global token", async () => {
    const { call } = await setup();
    expect(await call("GET", "/token")).toEqual({ status: 200, body: { team: null, repo: null } });
  });

  it("serves /health with no token", async () => {
    const { call } = await withToken();
    expect((await call("GET", "/health", undefined, null)).status).toBe(200);
  });

  it("has the client calls", async () => {
    const { client } = await setup();
    const made = await client.teamTokens.create({ team: "NS", repo: "o/r" });
    expect(readTeamToken(made.token)).toEqual({ team: "NS", repo: "o/r" });
    expect(await client.teamTokens.list()).toEqual([{ ...made, token: undefined }].map(({ token: _, ...t }) => t));
    expect((await client.teamTokens.revoke(made.id)).revokedAt).not.toBeNull();
    expect(await client.token.self()).toEqual({ team: null, repo: null });
  });
});
