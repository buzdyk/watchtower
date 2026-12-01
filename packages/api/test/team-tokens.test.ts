import { createHash } from "node:crypto";
import { createClient, createTokenWriter, DEFAULT_TEAM_SETTINGS, EXTRACTION_QUESTION, isRunnerState, readTeamToken } from "@watchtower/contract";
import { eq, isNull } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { exchanges, extractions, issues, releases, replies, replyRounds, sightings, teamTokens, wakeups, watches } from "../src/db/schema.ts";
import {
  agentRun,
  asHandoff,
  decisionInput,
  findingInput,
  issueInput,
  questionInput,
  reviewInput,
  setup,
  TOKEN,
} from "./helpers.ts";

// A store and a token of team NS, made with the global token.
async function withToken(options: Parameters<typeof setup>[0] = {}) {
  const ctx = await setup(options);
  const made = await ctx.call("POST", "/team-tokens", { team: "NS" });
  expect(made.status).toBe(201);
  return { ...ctx, made: made.body, token: made.body.token as string };
}

const forTeam = (team: string) => ({ status: 403, body: { error: `the token is for team ${team}` } });

const report = { claimStop: null, usageLimit: null };

// The lists with the team of the token. Each takes ?team=, and with a team token no team gives the team of the token.
const LISTS = [
  "/watches",
  "/chats",
  "/questions",
  "/extractions",
  "/sightings",
  "/sightings/hints/pending",
  "/in-progress",
  "/done",
  "/feed",
  "/asks",
  "/issues",
  "/issues/titles",
  "/reviews",
  "/metrics/prs",
  "/metrics/jev",
];

// A token of NS, and the rows of each list in WT and in NS: an issue, a closed issue with no watch, a watch with a run
// and a merged PR, a question, an ask, a review round, a chat, an open sighting, and an extraction that the user
// decided after a hint of Jev, of each team. The hint and the decision differ between the teams, so /metrics/jev
// differs too. NS has a runner report.
async function twoTeams() {
  const ctx = await withToken();
  const { client, db } = ctx;
  await client.runner.report(report, { team: "NS" });
  await client.issues.upsert([issueInput({ key: "WT-1" }), issueInput({ key: "NS-1", team: "NS" })]);
  for (const team of ["WT", "NS"]) {
    const key = `${team}-1`;
    const at = new Date().toISOString();
    await client.issues.upsert([issueInput({ key: `${team}-9`, team, status: "Done", closedAt: at })]);
    const run = await agentRun(client, key);
    await db.update(watches).set({ prUrl: `https://github.com/buzdyk/${team.toLowerCase()}/pull/1`, prOpenedAt: at, prMergedAt: at }).where(eq(watches.id, run.watchId!));
    await client.questions.create(questionInput(run.id));
    await client.asks.record({ runId: run.id, title: "Merge the PR", body: "Merge it." });
    await client.reviews.create(reviewInput((await asHandoff(db, run)).id));
    await client.chats.start({ prompt: "Look", team });
    await db.insert(sightings).values({ id: crypto.randomUUID(), issue: key, team, status: "open", message: null, watchId: null, createdAt: at, decidedAt: null });
    const e = await client.extractions.record({ runId: run.id, title: "Retry the sync", team });
    const [top, status] = team === "WT" ? (["fix", "fixed"] as const) : (["drop", "dropped"] as const);
    const probabilities = { file: 0.05, drop: 0.05, fix: 0.05, scope: 0.05, dev: 0.05, [top]: 0.8 };
    await client.extractions.addHint(e.id, { question: EXTRACTION_QUESTION, model: "jev-latest@1.14.0", probabilities });
    await db.update(extractions).set({ status, decidedAt: at, decidedBy: "user" }).where(eq(extractions.id, e.id));
  }
  // Each list has rows of both teams: with the global token, the list of WT and the list of NS differ.
  for (const path of LISTS) {
    const [wt, ns] = [await ctx.call("GET", `${path}?team=WT`), await ctx.call("GET", `${path}?team=NS`)];
    expect([path, wt.status, ns.status]).toEqual([path, 200, 200]);
    expect([path, wt.body]).not.toEqual([path, ns.body]);
  }
  return ctx;
}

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

  it("gives 403 on a list of another team, and the lists of the token team as the global token does", async () => {
    const { call, token } = await twoTeams();
    expect(await call("GET", "/questions?team=WT", undefined, token)).toEqual(forTeam("NS"));
    for (const path of LISTS) {
      const sep = path.includes("?") ? "&" : "?";
      expect([path, await call("GET", `${path}${sep}team=WT`, undefined, token)]).toEqual([path, forTeam("NS")]);
      expect([path, await call("GET", `${path}${sep}team=NS`, undefined, token)]).toEqual([path, await call("GET", `${path}${sep}team=NS`)]);
    }
    expect(await call("GET", "/runs?team=WT", undefined, token)).toEqual(forTeam("NS"));
  });

  it("gives only the rows of the token team on a list with no team", async () => {
    const { call, token } = await twoTeams();
    for (const path of LISTS) {
      const own = await call("GET", path, undefined, token);
      expect([path, own.status]).toEqual([path, 200]);
      expect([path, own.body]).toEqual([path, (await call("GET", `${path}?team=NS`)).body]);
    }
    // The global token with no team gives the rows of both teams, as before.
    const keys = (res: { body: { issue: string }[] }) => res.body.map((r) => r.issue).sort();
    expect(keys(await call("GET", "/watches"))).toEqual(["NS-1", "WT-1"]);
    expect(keys(await call("GET", "/watches", undefined, token))).toEqual(["NS-1"]);
    expect(keys(await call("GET", "/sightings/hints/pending"))).toEqual(["NS-1", "WT-1"]);
    expect(keys(await call("GET", "/sightings/hints/pending", undefined, token))).toEqual(["NS-1"]);
    expect((await call("GET", "/issues/titles", undefined, token)).body.map((i: { key: string }) => i.key).sort()).toEqual(["NS-1", "NS-9"]);
    expect((await call("GET", "/reviews")).body).toHaveLength(2);
    expect((await call("GET", "/reviews", undefined, token)).body).toHaveLength(1);
    expect((await call("GET", "/questions", undefined, token)).body).toHaveLength(1);
    expect((await call("GET", "/chats", undefined, token)).body.map((c: { team: string }) => c.team)).toEqual(["NS"]);
    // The metrics need a team with the global token, as before.
    expect((await call("GET", "/metrics/prs")).status).toBe(400);
    expect((await call("GET", "/metrics/jev")).status).toBe(400);
  });

  it("gives a team token the rounds on the PR of a watch of its team, also a round that a run of another team opened", async () => {
    const { call, client, db, token } = await withToken();
    await client.runner.report(report, { team: "NS" });
    const nsRun = await agentRun(client, "NS-1");
    await client.watches.setPr(nsRun.watchId!, { prUrl: "https://github.com/O/R/pull/7" });
    const r1 = await client.reviews.create({ ...reviewInput((await asHandoff(db, nsRun)).id), repo: "o/r", pr: 7 });
    const wtRun = await asHandoff(db, await agentRun(client, "WT-1"));
    const r2 = await client.reviews.create({ ...reviewInput(wtRun.id), repo: "o/r", pr: 7 });
    // A round of WT on a PR of no watch of NS.
    const r3 = await client.reviews.create({ ...reviewInput(wtRun.id), repo: "o/r", pr: 8 });
    const ids = (res: { body: { id: string }[] }) => res.body.map((r) => r.id);
    expect(ids(await call("GET", "/reviews?repo=o/r&pr=7", undefined, token))).toEqual([r2.id, r1.id]);
    expect(ids(await call("GET", "/reviews?repo=o/r&pr=8", undefined, token))).toEqual([]);
    expect(ids(await call("GET", "/reviews", undefined, token))).toEqual([r2.id, r1.id]);
    expect(ids(await call("GET", "/reviews?team=WT"))).toEqual([r3.id, r2.id]);
    // The path filter keeps the team filter.
    for (const r of [r1, r2, r3]) await client.reviews.addFinding(r.id, { ...findingInput("B1"), severity: "blocking", path: "src/a.ts" });
    expect(ids(await call("GET", "/reviews?repo=o/r&path=src/a.ts", undefined, token))).toEqual([r2.id, r1.id]);
    expect(ids(await call("GET", "/reviews?repo=o/r&path=src/a.ts&team=WT"))).toEqual([r3.id, r2.id]);
    expect(ids(await call("GET", "/reviews?repo=o/r&path=src/a.ts"))).toEqual([r3.id, r2.id, r1.id]);
  });

  it("gives an issue of the token team, and 403 for a key of another team", async () => {
    const { call, token } = await twoTeams();
    expect(await call("GET", "/issues/WT-1", undefined, token)).toEqual(forTeam("NS"));
    expect(await call("GET", "/issues/NS-1", undefined, token)).toEqual(await call("GET", "/issues/NS-1"));
    expect((await call("GET", "/issues/WT-1")).status).toBe(200);
  });

  it("gives 403 to an NS token on the metrics of WT", async () => {
    const { call, token } = await withToken();
    expect(await call("GET", "/metrics/prs?team=WT", undefined, token)).toEqual(forTeam("NS"));
    expect(await call("GET", "/metrics/jev?team=WT", undefined, token)).toEqual(forTeam("NS"));
  });

  it("gives a team token the whole runner of its team on GET /runners, and only the team key of the others", async () => {
    const { app, call, client, token } = await withToken({ teams: ["NS", "AB"] });
    await client.runner.report(report, { team: "WT" });
    await client.runner.report(report, { team: "NS" });
    await client.runner.report(report, { team: "AB" });
    const all = await call("GET", "/runners");
    expect(all.body.map((r: { team: string }) => r.team)).toEqual(["AB", "NS", "WT"]);
    expect(all.body.every((r: object) => "report" in r)).toBe(true);
    const ns = (await call("GET", "/runner?team=NS")).body;
    expect(await call("GET", "/runners", undefined, token)).toEqual({ status: 200, body: [{ team: "AB" }, ns, { team: "WT" }] });
    expect(await client.runner.list()).toEqual(all.body);
    // The contract client with the token parses the list, and isRunnerState keeps only the runner of its team.
    const nsClient = createClient({ baseUrl: "http://watchtower.test", token, fetch: (input, init) => Promise.resolve(app.request(input instanceof Request ? input : String(input), init)) });
    const list = await nsClient.runner.list();
    expect(list).toEqual([{ team: "AB" }, ns, { team: "WT" }]);
    expect(list.filter(isRunnerState)).toEqual([ns]);
  });

  it("opens GET /events to a team token, as before", async () => {
    const { app, token } = await withToken();
    const res = await app.request("/events", { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    await res.body!.cancel();
  });

  it("gives 403 on a route of another team, for a team in the query and in the body", async () => {
    const { call, token } = await withToken();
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
      ["POST", "/issues/rescope?team=WT"],
      ["GET", "/extractions/hints/pending?question=q&team=WT"],
      ["GET", "/runner/chat-titles/pending?team=WT"],
      ["POST", "/watches?team=WT", { issue: "WT-1" }],
      ["POST", "/issues/remove?team=WT", ["WT-1"]],
      ["POST", "/chats", { prompt: "Look", team: "WT" }],
      ["POST", "/ops", { action: "runner", team: "WT" }],
      ["GET", "/ops?team=WT"],
      ...LISTS.map((path) => ["GET", `${path}?team=WT`] as const),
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

    for (const issue of [issueInput({ key: "WT-6" }), issueInput({ key: "NS-6", team: "WT" })]) {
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

  // WT-1076: the remove skips a row of another team with no 403, and the team of the call is checked.
  it("removes only the rows of the team of the token on POST /issues/remove, and skips the rows of another team", async () => {
    const { call, db, token } = await withToken();
    await call("PUT", "/issues", [issueInput({ key: "WT-5" }), issueInput({ key: "NS-5", team: "NS" })]);
    const keys = async () => (await db.select({ key: issues.key }).from(issues)).map((r) => r.key).sort();
    expect(await call("POST", "/issues/remove?team=WT", ["WT-5"], token)).toEqual(forTeam("NS"));
    expect(await keys()).toEqual(["NS-5", "WT-5"]);
    expect(await call("POST", "/issues/remove", ["NS-5", "WT-5"], token)).toEqual({ status: 200, body: ["NS-5"] });
    expect(await keys()).toEqual(["WT-5"]);
    expect(await call("POST", "/issues/remove?team=WT", ["WT-5"])).toEqual({ status: 200, body: ["WT-5"] });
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

  // WT-1076: the team of a key is the team of its row. NS has issues with DEV-n keys, and WT shares DEV.
  it("checks the row team, not the key prefix, on the issue routes and on the start of a watch", async () => {
    const { call, client, token } = await withToken();
    await client.runner.report(report, { team: "NS" });
    // PUT /issues: the team of the issue, not the prefix of its key.
    expect((await call("PUT", "/issues", [issueInput({ key: "DEV-1", team: "NS" })], token)).status).toBe(200);
    expect(await call("PUT", "/issues", [issueInput({ key: "DEV-2", team: "WT" })], token)).toEqual(forTeam("NS"));
    await client.issues.upsert([issueInput({ key: "DEV-2", team: "WT" })]);
    // GET /issues/:key: 403 for a row of another team, 404 with no row.
    expect((await call("GET", "/issues/DEV-1", undefined, token)).status).toBe(200);
    expect(await call("GET", "/issues/DEV-2", undefined, token)).toEqual(forTeam("NS"));
    expect((await call("GET", "/issues/DEV-3", undefined, token)).status).toBe(404);
    // PUT /issues/blockers: 403 for a blocked issue whose row is of another team. A key with no row passes.
    const blocker = { key: "DEV-9", status: "Todo", closedAt: null };
    expect(await call("PUT", "/issues/blockers", [{ issue: "DEV-2", blocker }], token)).toEqual(forTeam("NS"));
    expect((await call("PUT", "/issues/blockers", [{ issue: "DEV-1", blocker }, { issue: "DEV-3", blocker }], token)).status).toBe(200);
    // POST /issues/remove: a row of another team is skipped, with no 403.
    expect(await call("POST", "/issues/remove", ["DEV-2"], token)).toEqual({ status: 200, body: [] });
    // The start of a watch: the row team, else the team of the token.
    expect(await call("POST", "/watches", { issue: "DEV-2" }, token)).toEqual(forTeam("NS"));
    const started = await call("POST", "/watches", { issue: "DEV-4" }, token);
    expect([started.status, started.body.watch.team]).toEqual([201, "NS"]);
    expect((await call("POST", "/watches", { issue: "DEV-1" }, token)).body.watch.team).toBe("NS");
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

// The rows of each kind of the routes by ID, all of team WT, and an NS run. A row with no route that makes it goes
// straight into the store. A draft that does not exist has the team of the row of its root key (WT-1076).
async function rowsOfWt(ctx: Awaited<ReturnType<typeof withToken>>) {
  const { client, db } = ctx;
  await client.issues.upsert([issueInput({ key: "WT-1" }), issueInput({ key: "WT-2" })]);
  await ctx.call("PUT", "/runner?team=NS", { claimStop: null, usageLimit: null });
  const run = await agentRun(client, "WT-1");
  const nsRun = await agentRun(client, "NS-1");
  const nsReview = await client.reviews.create(reviewInput((await asHandoff(db, await agentRun(client, "NS-2"))).id));
  const nsFinding = await client.reviews.addFinding(nsReview.id, { ...findingInput("B1"), severity: "blocking" });
  const { chat, run: chatRun } = await client.chats.start({ prompt: "Look" });
  const question = await client.questions.create({ ...questionInput(run.id), toolCallId: "wt-question" });
  const ask = await client.asks.record({ runId: run.id, title: "Set a token", body: "Put it in .env." });
  const check = await client.checks.record({ runId: run.id, title: "Check the page", body: "It loads." });
  const extraction = await client.extractions.record({ runId: run.id, title: "Later", team: "WT" });
  const review = await client.reviews.create(reviewInput((await asHandoff(db, run)).id));
  const finding = await client.reviews.addFinding(review.id, { ...findingInput("B1"), severity: "blocking" });
  const at = new Date().toISOString();
  const [wakeup] = await db.insert(wakeups).values({ id: crypto.randomUUID(), runId: run.id, reason: "question-answered", refId: question.id, createdAt: at }).returning();
  const [release] = await db.insert(releases).values({ id: crypto.randomUUID(), runId: run.id, team: "WT", status: "running", prs: [], startedAt: at }).returning();
  const [round] = await db
    .insert(replyRounds)
    .values({ id: crypto.randomUUID(), watchId: run.watchId!, runId: run.id, repo: "o/r", pr: 1, headSha: "a", pushSha: "b", status: "draft", createdAt: at })
    .returning();
  const [reply] = await db
    .insert(replies)
    .values({ id: crypto.randomUUID(), roundId: round!.id, threadId: "t", pr: 1, triage: "answer", body: "Done.", resolve: false })
    .returning();
  const [sighting] = await db.insert(sightings).values({ id: crypto.randomUUID(), issue: "WT-7", team: "WT", status: "open", createdAt: at }).returning();
  // A closed exchange of the run.
  const [exchange] = await db
    .insert(exchanges)
    .values({
      id: crypto.randomUUID(),
      runId: run.id,
      watchId: run.watchId,
      n: 99,
      input: "message",
      inputText: "Go on",
      activitySeq: 0,
      messageSeq: 0,
      questionSeq: 0,
      durationMs: 0,
      end: "reply",
      startedAt: at,
      endedAt: at,
    })
    .returning();
  return {
    run,
    nsRun,
    nsFinding,
    chat,
    chatRun,
    question,
    ask,
    check,
    extraction,
    review,
    finding,
    wakeup: wakeup!,
    release: release!,
    round: round!,
    reply: reply!,
    sighting: sighting!,
    exchange: exchange!,
  };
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
      // The router matches the decoded path: an escaped letter in the first part or in the ID is the same route and ID.
      ["PATCH", `/%72uns/${r.run.id}`, { status: "done" }],
      ["PATCH", `/runs/%${r.run.id.charCodeAt(0).toString(16)}${r.run.id.slice(1)}`, { status: "done" }],
      ["POST", `/%77atches/${r.run.watchId}/done`, {}],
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
      ["PUT", `/exchanges/${r.exchange.id}/mark`, { value: "right" }],
      ["DELETE", `/exchanges/${r.exchange.id}/mark`],
      ["GET", "/drafts/WT-1"],
      ["POST", "/drafts/WT-2", { runId: r.nsRun.id, members: [{ key: "WT-2", updatedAt: new Date().toISOString() }] }],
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
    const { run, nsFinding } = await rowsOfWt(ctx);
    // A WT watch with no active run: the global token queues a run on it.
    const idle = await ctx.client.watches.create({ issue: "WT-8" }, { team: "WT" });
    await ctx.client.runs.update(idle.run.id, { status: "done" });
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
      ["/drafts/NS-5", { runId: run.id, members: [{ key: "NS-5", updatedAt: new Date().toISOString() }] }],
      [`/findings/${nsFinding.id}/answers`, { authorRunId: run.id, triage: "answer", body: "No." }],
      ["/runs", { watchId: idle.watch.id, kind: "scoping" }],
    ] as const) {
      expect([path, await call("POST", path, body, token)]).toEqual([path, forTeam("NS")]);
    }
    expect(await dump(db)).toEqual(before);
    expect((await call("POST", "/runs", { watchId: idle.watch.id, kind: "scoping" })).status).toBe(201);
  });

  it("gives 403 to the run ID of another team on each draft write after the open, and changes nothing", async () => {
    const ctx = await withToken();
    const { call, client, db, token } = ctx;
    // Only the global token opens a draft of an NS root for a WT run.
    const run = await agentRun(client, "WT-1");
    const spec = "## What\nStore runs.\n\n## Scope\nThe API.\n\n## Done when\nTests pass.\n\n## Open\nNone.";
    await client.drafts.open("NS-5", { runId: run.id, members: [{ key: "NS-5", updatedAt: new Date().toISOString() }] });
    const doc = (ref: string, action: string) => ({ runId: run.id, turn: "t1", ref, action, title: "A title", markdown: spec });
    expect((await call("PUT", "/drafts/NS-5/docs/NS-5", doc("NS-5", "update"))).status).toBe(200);
    expect((await call("PUT", "/drafts/NS-5/docs/new-a", doc("new-a", "create"))).status).toBe(200);
    expect((await call("POST", "/drafts/NS-5/complete")).status).toBe(202);
    const wakeupOf = async () => (await db.select().from(wakeups).where(isNull(wakeups.ackedAt))).find((w) => w.reason === "scoping-complete")!.id;
    const wakeupId = await wakeupOf();
    const failure = { step: "check", ref: null, error: "No page.", changed: [] };
    const writes = [
      ["PUT", "/drafts/NS-5/docs/new-a", doc("new-a", "create")],
      ["POST", "/drafts/NS-5/docs/new-a/publish", { runId: run.id, step: "write" }],
      ["POST", "/drafts/NS-5/publish/read", { runId: run.id }],
      ["DELETE", "/drafts/NS-5/docs/new-a", { runId: run.id }],
      ["POST", "/drafts/NS-5/publish/fail", { runId: run.id, wakeupId, failure }],
      ["POST", "/drafts/NS-5/publish/done", { runId: run.id, wakeupId }],
    ] as const;
    const before = await dump(db);
    for (const [method, path, body] of writes) {
      expect([method, path, await call(method, path, body, token)]).toEqual([method, path, forTeam("NS")]);
    }
    expect(await dump(db)).toEqual(before);
    // The same requests pass for the global token: the 403 comes only from the team check. A fail ends the
    // publish, so the done takes the wakeup of a new publish.
    for (const [method, path, body] of writes) {
      const done = path.endsWith("/publish/done");
      if (done) expect((await call("POST", "/drafts/NS-5/complete")).status).toBe(202);
      const res = await call(method, path, done ? { ...body, wakeupId: await wakeupOf() } : body);
      expect([method, path, res.status]).toEqual([method, path, 200]);
    }
  });

  it("gives 403 to a repeat of a tool call of another team, on each route that takes a tool call ID", async () => {
    const ctx = await withToken();
    const { call, token } = ctx;
    const { run, nsRun, chat, chatRun } = await rowsOfWt(ctx);
    const nsChat = (await call("POST", "/chats", { prompt: "Look", team: "NS" })).body;
    const search = { question: "Which?", status: "failed", summary: null, sources: [], queries: ["q"], fetched: [], error: "No page." };
    const items = [{ issue: "WT-3", summary: "It fits the ask." }];
    // The path and the body of the WT row, then of the repeat with an NS run.
    const cases: [string, string, Record<string, unknown>, string, Record<string, unknown>][] = [
      ["/asks", "/asks", { runId: run.id, title: "Set a token", body: "Put it in .env." }, "/asks", { runId: nsRun.id, title: "Set a token", body: "Put it in .env." }],
      ["/checks", "/checks", { runId: run.id, title: "Check the page", body: "It loads." }, "/checks", { runId: nsRun.id, title: "Check the page", body: "It loads." }],
      ["/extractions", "/extractions", { runId: run.id, title: "Later", team: "WT" }, "/extractions", { runId: nsRun.id, title: "Later", team: "NS" }],
      ["/searches", "/searches", { runId: run.id, ...search }, "/searches", { runId: nsRun.id, ...search }],
      ["/questions/decisions", "/questions/decisions", decisionInput(run.id), "/questions/decisions", decisionInput(nsRun.id)],
      ["/questions", "/questions", questionInput(run.id), "/questions", questionInput(nsRun.id)],
      ["suggestions", `/chats/${chat.id}/suggestions`, { runId: chatRun.id, items }, `/chats/${nsChat.chat.id}/suggestions`, { runId: nsChat.run.id, items }],
    ];
    for (const [name, wtPath, wtBody, nsPath, nsBody] of cases) {
      const toolCallId = `wt-repeat-${name}`;
      expect([name, (await call("POST", wtPath, { ...wtBody, toolCallId })).status]).toEqual([name, 201]);
      expect([name, await call("POST", nsPath, { ...nsBody, toolCallId }, token)]).toEqual([name, forTeam("NS")]);
    }
  });

  it("gives a file-extraction wakeup to the team of its extraction: its runner lists it and acks it, a third team gets 403", async () => {
    const ctx = await withToken({ teams: ["NS", "XY"] });
    const { call, client, token } = ctx;
    const { run } = await rowsOfWt(ctx);
    const extraction = await client.extractions.record({ runId: run.id, title: "Later", team: "NS" });
    await client.extractions.file(extraction.id);
    const listed = await call("GET", "/wakeups", undefined, token);
    expect(listed).toEqual({ status: 200, body: [expect.objectContaining({ reason: "file-extraction", runId: run.id, refId: extraction.id })] });
    const wakeup = listed.body[0].id as string;
    const xy = (await call("POST", "/team-tokens", { team: "XY" })).body.token;
    expect(await call("POST", `/wakeups/${wakeup}/ack`, {}, xy)).toEqual(forTeam("XY"));
    expect((await call("POST", `/wakeups/${wakeup}/ack`, {}, token)).status).toBe(200);
    expect(await call("GET", "/wakeups", undefined, token)).toEqual({ status: 200, body: [] });
  });

  it("passes an extraction of an NS run with target WT for an NS token and a WT token, and gives 403 for a third team", async () => {
    const ctx = await withToken({ teams: ["NS", "XY"] });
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

// The lists of WT-1016 with the team of the token. A release is of the team of its run, a usage PR and a waiting check
// of the team of the watch.
const RELEASE_LISTS = ["/releases", "/releases?unpublished=1", "/usage/prs", "/checks/waiting"];

// A token of NS, and in WT: a watch with a merged PR, a waiting check and a done release with no publish. The ops run
// of the release is in a watch of WT.
async function wtRows() {
  const ctx = await withToken();
  const { client, db } = ctx;
  await client.runner.report(report, { team: "NS" });
  const run = await agentRun(client, "WT-1");
  const at = new Date().toISOString();
  await db.update(watches).set({ prUrl: "https://github.com/buzdyk/wt/pull/1", prOpenedAt: at, prMergedAt: at }).where(eq(watches.id, run.watchId!));
  await client.checks.record({ runId: run.id, title: "Check the page", body: "It loads." });
  const { run: ops } = await client.ops.start({ action: "release", team: "WT" });
  await client.runs.claim({ kind: "ops", team: "WT" });
  await client.releases.finish(ops.id, { status: "done", sha: "a".repeat(40), failedStep: null, prs: [] });
  return { ...ctx, run, ops };
}

// The rows of wtRows, and the same rows in NS. Only the WT runner makes a release, so the release of NS goes straight
// into the store, on the run of the NS watch.
async function bothTeams() {
  const ctx = await wtRows();
  const { client, db } = ctx;
  const nsRun = await agentRun(client, "NS-1");
  const at = new Date().toISOString();
  await db.update(watches).set({ prUrl: "https://github.com/buzdyk/ns/pull/1", prOpenedAt: at, prMergedAt: at }).where(eq(watches.id, nsRun.watchId!));
  await client.checks.record({ runId: nsRun.id, title: "Check the page", body: "It loads." });
  await db.insert(releases).values({ id: crypto.randomUUID(), runId: nsRun.id, team: "NS", status: "done", sha: "b".repeat(40), prs: [], startedAt: at, finishedAt: at, number: 1 });
  return { ...ctx, nsRun };
}

// The team of each row of a list of RELEASE_LISTS: the run of a release, or the watch of a usage PR or a check.
function teamsOf(ctx: Awaited<ReturnType<typeof bothTeams>>, body: { runId?: string; watchId?: string }[]) {
  const ns = [ctx.nsRun.id, ctx.nsRun.watchId];
  return body.map((row) => (ns.includes(row.runId ?? row.watchId ?? null) ? "NS" : "WT"));
}

describe("team tokens on GET /releases, /usage/prs and /checks/waiting", () => {
  it("gives the global token all the rows with no team, and only the rows of the team with ?team=", async () => {
    const ctx = await bothTeams();
    for (const path of RELEASE_LISTS) {
      const sep = path.includes("?") ? "&" : "?";
      const all = await ctx.call("GET", path);
      expect([path, all.status, teamsOf(ctx, all.body).toSorted()]).toEqual([path, 200, ["NS", "WT"]]);
      for (const team of ["WT", "NS"]) {
        const one = await ctx.call("GET", `${path}${sep}team=${team}`);
        expect([path, one.status, teamsOf(ctx, one.body)]).toEqual([path, 200, [team]]);
      }
      expect([path, (await ctx.call("GET", `${path}${sep}team=ns`)).status]).toEqual([path, 400]);
    }
  });

  it("gives a team token only the rows of its team, with no team and with its team, and 403 for another team", async () => {
    const ctx = await bothTeams();
    const { call, token } = ctx;
    for (const path of RELEASE_LISTS) {
      const sep = path.includes("?") ? "&" : "?";
      const ns = await call("GET", `${path}${sep}team=NS`);
      const own = await call("GET", path, undefined, token);
      expect([path, own.status, teamsOf(ctx, own.body)]).toEqual([path, 200, ["NS"]]);
      expect([path, own.body]).toEqual([path, ns.body]);
      expect([path, await call("GET", `${path}${sep}team=NS`, undefined, token)]).toEqual([path, ns]);
      expect([path, await call("GET", `${path}${sep}team=WT`, undefined, token)]).toEqual([path, forTeam("NS")]);
    }
  });

  it("gives a token of a team other than WT an empty list of releases and of waiting checks, not a 403", async () => {
    const { call, token } = await wtRows();
    for (const path of ["/releases", "/releases?unpublished=1", "/checks/waiting"]) {
      expect([path, (await call("GET", path)).body]).toEqual([path, [expect.anything()]]);
      expect([path, await call("GET", path, undefined, token)]).toEqual([path, { status: 200, body: [] }]);
    }
  });
});
