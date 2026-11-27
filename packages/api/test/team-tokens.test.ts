import { createHash } from "node:crypto";
import { createTokenWriter, DEFAULT_TEAM_SETTINGS, readTeamToken } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { issues, teamTokens } from "../src/db/schema.ts";
import { agentRun, issueInput, questionInput, setup, TOKEN } from "./helpers.ts";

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

  it("checks the team in the path of /teams/:team/... against the team of the token", async () => {
    const { call, token } = await withToken();
    expect((await call("POST", "/bundles", { name: "ns" })).status).toBe(201);
    const file = { path: "docs/skills/a/SKILL.md", content: "a", executable: false };
    expect((await call("POST", "/bundles/ns/versions", { base: null, note: "first", files: [file] })).status).toBe(201);
    const base = async (team: string) => (await call("GET", `/teams/${team}/settings/versions`)).body.length || null;
    for (const team of ["NS", "WT"]) {
      expect((await call("PUT", `/teams/${team}/bundle`, { bundle: "ns" })).status).toBe(200);
      const settings = { base: await base(team), note: "first", settings: { ...DEFAULT_TEAM_SETTINGS, maxRuns: 5 } };
      expect((await call("POST", `/teams/${team}/settings/versions`, settings)).status).toBe(201);
    }
    const secondOf = async (team: string) => ({ base: await base(team), note: "second", settings: { ...DEFAULT_TEAM_SETTINGS, maxRuns: 7 } });
    const second = { NS: await secondOf("NS"), WT: await secondOf("WT") };

    const routes = (team: "NS" | "WT") =>
      [
        ["GET", `/teams/${team}/bundle`],
        ["PUT", `/teams/${team}/bundle`, { bundle: "ns" }],
        ["GET", `/teams/${team}/settings`],
        ["GET", `/teams/${team}/settings/versions`],
        ["GET", `/teams/${team}/settings/versions/1`],
        ["POST", `/teams/${team}/settings/versions`, second[team]],
        ["GET", `/teams/${team}/health`],
      ] as const;
    for (const [method, path, body] of routes("NS")) {
      const res = await call(method, path, body, token);
      expect([method, path, res.status]).toEqual([method, path, method === "POST" ? 201 : 200]);
    }
    for (const [method, path, body] of routes("WT")) {
      expect([method, path, await call(method, path, body, token)]).toEqual([method, path, forTeam("NS")]);
    }
    // No write for the 403: WT keeps its settings versions.
    expect(await base("WT")).toBe(second.WT.base);
    // The global token as before.
    for (const [method, path, body] of routes("WT")) {
      expect((await call(method, path, body)).status, `${method} ${path}`).toBe(method === "POST" ? 201 : 200);
    }
  });

  it("writes the issues of the team of the token on PUT /issues, also with a previous key of another team", async () => {
    const { call, db, token } = await withToken();
    expect((await call("PUT", "/issues", [issueInput({ key: "WT-5" })])).status).toBe(200);

    for (const issue of [issueInput({ key: "WT-6" }), issueInput({ key: "WT-6", team: "NS" }), issueInput({ key: "NS-6", team: "WT" })]) {
      const batch = [issueInput({ key: "NS-1", team: "NS" }), issue];
      expect(await call("PUT", "/issues", batch, token)).toEqual(forTeam("NS"));
    }
    expect((await db.select({ key: issues.key }).from(issues)).map((r) => r.key)).toEqual(["WT-5"]);

    // An NS runner syncs an issue that moved from WT to NS: the api stores the NS key and drops the WT key.
    const moved = issueInput({ key: "NS-12", team: "NS", previousKeys: ["WT-5"], updatedAt: "2026-10-02T00:00:00.000Z" });
    const put = await call("PUT", "/issues", [moved], token);
    expect(put.status).toBe(200);
    expect((await db.select({ key: issues.key }).from(issues)).map((r) => r.key)).toEqual(["NS-12"]);

    // The global token as before.
    expect((await call("PUT", "/issues", [issueInput({ key: "WT-7" })])).status).toBe(200);
  });

  it("removes only the keys of the team of the token on POST /issues/remove", async () => {
    const { call, db, token } = await withToken();
    await call("PUT", "/issues", [issueInput({ key: "WT-5" }), issueInput({ key: "NS-5", team: "NS" })]);
    expect(await call("POST", "/issues/remove", ["NS-5", "WT-5"], token)).toEqual(forTeam("NS"));
    const keys = async () => (await db.select({ key: issues.key }).from(issues)).map((r) => r.key).sort();
    expect(await keys()).toEqual(["NS-5", "WT-5"]);
    expect(await call("POST", "/issues/remove", ["NS-5"], token)).toEqual({ status: 200, body: ["NS-5"] });
    expect(await call("POST", "/issues/remove", ["WT-5"])).toEqual({ status: 200, body: ["WT-5"] });
    expect(await keys()).toEqual([]);
  });

  it("sets only the blockers of the issues of the team of the token on PUT /issues/blockers", async () => {
    const { call, token } = await withToken();
    await call("PUT", "/issues", [issueInput({ key: "WT-1" }), issueInput({ key: "NS-1", team: "NS" })]);
    const blocker = (key: string) => ({ key, status: "In Progress", closedAt: null });
    const own = { issue: "NS-1", blocker: blocker("WT-1") };
    const blocked = async (key: string) => (await call("GET", `/issues/${key}`)).body.blockers.map((b: { key: string }) => b.key);
    expect(await call("PUT", "/issues/blockers", [own, { issue: "WT-1", blocker: blocker("NS-1") }], token)).toEqual(forTeam("NS"));
    expect([await blocked("NS-1"), await blocked("WT-1")]).toEqual([[], []]);
    // A blocker of another team passes.
    expect((await call("PUT", "/issues/blockers", [own], token)).status).toBe(200);
    expect(await blocked("NS-1")).toEqual(["WT-1"]);
    // The global token as before.
    expect((await call("PUT", "/issues/blockers?team=WT", [{ issue: "WT-1", blocker: blocker("NS-1") }])).status).toBe(200);
    expect(await blocked("WT-1")).toEqual(["NS-1"]);
  });

  it("gives 403 to a team token on the writes of the bundle store, and serves its reads", async () => {
    const { call, token } = await withToken();
    expect((await call("POST", "/bundles", { name: "wt" })).status).toBe(201);
    const version = { base: null, note: "first", files: [{ path: "a", content: "a", executable: false }] };
    const only = { status: 403, body: { error: "only the global token writes bundles" } };
    expect(await call("POST", "/bundles", { name: "ns" }, token)).toEqual(only);
    expect(await call("POST", "/bundles/wt/versions", version, token)).toEqual(only);
    expect((await call("GET", "/bundles/wt/versions")).body).toEqual([]);
    expect((await call("POST", "/bundles/wt/versions", version)).status).toBe(201);
    for (const path of ["/bundles", "/bundles/wt/versions", "/bundles/wt/versions/1"]) {
      expect((await call("GET", path, undefined, token)).status, path).toBe(200);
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

  it("has the client calls: the list in createClient, the make and the revoke in createTokenWriter", async () => {
    const { app, client } = await setup();
    const writer = createTokenWriter({
      baseUrl: "http://watchtower.test",
      token: TOKEN,
      fetch: (input, init) => Promise.resolve(app.request(input instanceof Request ? input : String(input), init)),
    });
    const made = await writer.create({ team: "NS" });
    expect(readTeamToken(made.token)).toEqual({ team: "NS" });
    expect(await client.teamTokens.list()).toEqual([{ ...made, token: undefined }].map(({ token: _, ...t }) => t));
    expect((await writer.revoke(made.id)).revokedAt).not.toBeNull();
    expect(Object.keys(client.teamTokens)).toEqual(["list"]);
    expect(await client.token.self()).toEqual({ team: null });
  });
});
