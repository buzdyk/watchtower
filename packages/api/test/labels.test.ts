import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { ApiRequestError, type Client, type ExchangeCommit } from "@watchtower/contract";
import { activity, exchangeLabels, exchanges, wakeups } from "../src/db/schema.ts";
import { pruneActivity } from "../src/routes/activity.ts";
import { asHandoff, findingInput, reviewInput, setup, syncTodo, prefixTeam } from "./helpers.ts";

const RUNNER = randomUUID();
const HEAD = "a".repeat(40);
const LATER = "b".repeat(40);

type Setup = Awaited<ReturnType<typeof setup>>;
type Db = Setup["db"];

const commit = (subject: string, files: string[]): ExchangeCommit => ({ sha: randomUUID().replace(/-/g, "").padEnd(40, "0"), subject, files, added: 1, removed: 0 });

// A claimed run of a new watch. Its agent has a session, so a user message gets a chat-reply wakeup.
async function claimed(client: Client, issue = "WT-1") {
  await client.watches.create({ issue }, { team: prefixTeam(issue) });
  const run = (await client.runs.claim({ runner: RUNNER, team: "WT" }))!;
  await client.runs.update(run.id, { sdkSessionId: "sdk-1" });
  return run;
}

// A run whose start exchange closed with the commits.
async function closed(client: Client, commits: ExchangeCommit[] | null = []) {
  const run = await claimed(client);
  await client.runs.update(run.id, { status: "waiting", runner: RUNNER, commits });
  const [exchange] = await client.runs.exchanges(run.id);
  return { run, exchange: exchange! };
}

async function wakeupOf(db: Db, runId: string) {
  const [row] = await db
    .select()
    .from(wakeups)
    .where(and(eq(wakeups.runId, runId), isNull(wakeups.ackedAt)))
    .orderBy(asc(wakeups.createdAt), asc(wakeups.seq));
  return row!;
}

// A message turn on the waiting run that closes with the commits. Returns the new exchange.
async function messageTurn(client: Client, db: Db, run: { id: string; watchId: string | null }, commits: ExchangeCommit[] | null) {
  await client.watches.addMessage(run.watchId!, { text: "Go on" });
  const wakeup = await wakeupOf(db, run.id);
  await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup.id, runner: RUNNER });
  await client.wakeups.ack(wakeup.id);
  await client.runs.update(run.id, { status: "waiting", runner: RUNNER, commits });
  return (await client.runs.exchanges(run.id)).at(-1)!;
}

const status = (p: Promise<unknown>) => p.then(() => 200, (e: unknown) => (e instanceof ApiRequestError ? e.status : Promise.reject(e)));

const labelsOf = (db: Db) => db.select().from(exchangeLabels);

describe("the mark of the user on an exchange", () => {
  it("puts one mark label on a closed exchange", async () => {
    const { client } = await setup();
    const { run, exchange } = await closed(client);
    const label = await client.exchanges.putMark(exchange.id, { value: "right" });
    expect(label).toEqual({
      id: expect.any(String),
      exchangeId: exchange.id,
      runId: run.id,
      source: "mark",
      value: "right",
      findingId: null,
      createdAt: expect.any(String),
    });
    expect(await client.runs.labels(run.id)).toEqual([label]);
  });

  it("a second mark replaces the first: one mark for each exchange", async () => {
    const { client } = await setup();
    const { run, exchange } = await closed(client);
    const first = await client.exchanges.putMark(exchange.id, { value: "right" });
    const second = await client.exchanges.putMark(exchange.id, { value: "missed" });
    expect(second).toMatchObject({ id: first.id, value: "missed" });
    expect(await client.runs.labels(run.id)).toEqual([second]);
  });

  it("DELETE clears the mark, with 204 also when the exchange has no mark", async () => {
    const { call, client } = await setup();
    const { run, exchange } = await closed(client);
    await client.exchanges.putMark(exchange.id, { value: "right" });
    expect(await call("DELETE", `/exchanges/${exchange.id}/mark`)).toEqual({ status: 204, body: null });
    expect(await client.runs.labels(run.id)).toEqual([]);
    expect(await call("DELETE", `/exchanges/${exchange.id}/mark`)).toEqual({ status: 204, body: null });
    expect(await client.exchanges.clearMark(exchange.id)).toBeUndefined();
  });

  it("gives 404 for PUT and DELETE on an exchange that does not exist, and for the labels of a run that does not exist", async () => {
    const { client } = await setup();
    expect(await status(client.exchanges.putMark("nope", { value: "right" }))).toBe(404);
    expect(await status(client.exchanges.clearMark("nope"))).toBe(404);
    expect(await status(client.runs.labels("nope"))).toBe(404);
  });

  it("gives 409 for PUT on an open exchange", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const [open] = await db.select().from(exchanges).where(eq(exchanges.runId, run.id));
    expect(open!.endedAt).toBeNull();
    expect(await status(client.exchanges.putMark(open!.id, { value: "right" }))).toBe(409);
    expect(await labelsOf(db)).toEqual([]);
  });

  it("gives 400 for a value that is not a label value", async () => {
    const { call, client } = await setup();
    const { exchange } = await closed(client);
    expect((await call("PUT", `/exchanges/${exchange.id}/mark`, { value: "maybe" })).status).toBe(400);
  });

  it("lists the labels of the run by createdAt", async () => {
    const { client, db } = await setup();
    const { run, exchange } = await closed(client);
    const next = await messageTurn(client, db, run, []);
    const a = await client.exchanges.putMark(next.id, { value: "missed" });
    const b = await client.exchanges.putMark(exchange.id, { value: "right" });
    expect(await client.runs.labels(run.id)).toEqual([a, b]);
  });

  it("a new mark replaces the value and the createdAt of the old mark", async () => {
    const { client, db } = await setup();
    const { run, exchange } = await closed(client);
    const next = await messageTurn(client, db, run, []);
    const a = await client.exchanges.putMark(exchange.id, { value: "right" });
    const b = await client.exchanges.putMark(next.id, { value: "missed" });
    const again = await client.exchanges.putMark(exchange.id, { value: "missed" });
    expect(again).toMatchObject({ id: a.id, value: "missed" });
    expect(again.createdAt).not.toBe(a.createdAt);
    expect(await client.runs.labels(run.id)).toEqual([b, again]);
  });

  it("the labels stay after the retention of the activity, as the exchanges do", async () => {
    const { client, db } = await setup();
    const { run, exchange } = await closed(client);
    await client.runs.addActivity(run.id, { kind: "stop", at: new Date().toISOString() });
    const label = await client.exchanges.putMark(exchange.id, { value: "right" });
    await pruneActivity(db, 1, Date.now() + 10 * 86_400_000);
    expect(await db.select().from(activity).where(eq(activity.runId, run.id))).toEqual([]);
    expect(await client.runs.labels(run.id)).toEqual([label]);
  });
});

describe("the labels of an exchange that a put back reopens", () => {
  // A run whose turn a cut left open, a mark on it after a chat-reply turn closed it, and a put back with an interrupt
  // that reopens it.
  async function markedThenReopened({ client, db }: Setup) {
    const run = await claimed(client);
    await client.runs.update(run.id, { head: HEAD });
    await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    const restart = await wakeupOf(db, run.id);
    await client.watches.addMessage(run.watchId!, { text: "Use Postgres" });
    const reply = (await db.select().from(wakeups).where(and(eq(wakeups.runId, run.id), eq(wakeups.reason, "chat-reply"))))[0]!;
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: reply.id, runner: RUNNER, head: LATER });
    const [cut] = await client.runs.exchanges(run.id);
    const label = await client.exchanges.putMark(cut!.id, { value: "right" });
    await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER, putBack: true });
    const [reopened] = await db.select().from(exchanges).where(and(eq(exchanges.runId, run.id), isNull(exchanges.endedAt)));
    expect(reopened!.id).toBe(cut!.id);
    return { run, cut: cut!, label, restart };
  }

  it("keeps the labels, and a later close keeps them", async () => {
    const s = await setup();
    const { client } = s;
    const { run, label, restart } = await markedThenReopened(s);
    expect(await client.runs.labels(run.id)).toEqual([label]);
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, wakeupIds: [restart.id], runner: RUNNER });
    await client.wakeups.ack(restart.id);
    await client.runs.update(run.id, { status: "done", runner: RUNNER, commits: [] });
    expect((await client.runs.exchanges(run.id)).map((e) => e.endedAt)).not.toContain(null);
    expect(await client.runs.labels(run.id)).toEqual([label]);
  });

  it("a drop of the exchange drops its labels", async () => {
    const s = await setup();
    const { client, db } = s;
    const { run, cut } = await markedThenReopened(s);
    // The change to queued drops the open exchange.
    await client.runs.update(run.id, { status: "queued", heldBy: ["WT-9"] });
    expect(await db.select().from(exchanges).where(eq(exchanges.id, cut.id))).toEqual([]);
    expect(await labelsOf(db)).toEqual([]);
  });
});

describe("the finding label of a fix answer", () => {
  // A review round on the watch of the run, and a finding on the path. The run is the reviewer and the author.
  async function findingOn({ client, db }: Setup, run: { id: string }, path: string) {
    const review = await client.reviews.create(reviewInput((await asHandoff(db, run)).id));
    return client.reviews.addFinding(review.id, { ...findingInput("B1"), severity: "blocking", path });
  }

  const fix = (authorRunId: string) => ({ triage: "fix" as const, body: "Fixed.", fixedIn: "abc1234", pinningTest: "test/a.test.ts", authorRunId });

  it("puts one missed label on the latest exchange of the watch whose commits changed the path of the finding", async () => {
    const s = await setup();
    const { client, db } = s;
    const { run, exchange: early } = await closed(client, [commit("Store the runs", ["src/app.ts"])]);
    const later = await messageTurn(client, db, run, [commit("Add the routes", ["src/app.ts", "src/b.ts"])]);
    // A later exchange that changed another file does not match.
    await messageTurn(client, db, run, [commit("Fix the docs", ["docs/a.md"])]);
    const finding = await findingOn(s, run, "src/app.ts");
    await client.findings.answer(finding.id, fix(run.id));
    expect(await client.runs.labels(run.id)).toEqual([
      { id: expect.any(String), exchangeId: later.id, runId: run.id, source: "finding", value: "missed", findingId: finding.id, createdAt: expect.any(String) },
    ]);
    expect(later.id).not.toBe(early.id);
  });

  it("matches an exchange of an earlier run of the watch, and labels it with the run of the exchange", async () => {
    const s = await setup();
    const { client, db } = s;
    const { run, exchange } = await closed(client, [commit("Store the runs", ["src/app.ts"])]);
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    await syncTodo(client);
    const handoff = await client.runs.create({ watchId: run.watchId!, kind: "handoff" });
    const finding = await findingOn(s, handoff, "src/app.ts");
    await client.findings.answer(finding.id, fix(handoff.id));
    expect(await labelsOf(db)).toMatchObject([{ exchangeId: exchange.id, runId: run.id }]);
    expect(await client.runs.labels(handoff.id)).toEqual([]);
  });

  it("skips a merge of the base: its files are the changes of the base", async () => {
    const s = await setup();
    const { client, db } = s;
    const { run, exchange } = await closed(client, [commit("Store the runs", ["src/app.ts"])]);
    await messageTurn(client, db, run, [commit("Merge remote-tracking branch 'origin/main' into wt-1", ["src/app.ts"])]);
    const finding = await findingOn(s, run, "src/app.ts");
    await client.findings.answer(finding.id, fix(run.id));
    expect((await labelsOf(db)).map((l) => l.exchangeId)).toEqual([exchange.id]);
  });

  it("an exchange with commits null newer than the first match stops the search: no label", async () => {
    const s = await setup();
    const { client, db } = s;
    const { run } = await closed(client, [commit("Store the runs", ["src/app.ts"])]);
    await messageTurn(client, db, run, null);
    const finding = await findingOn(s, run, "src/app.ts");
    await client.findings.answer(finding.id, fix(run.id));
    expect(await labelsOf(db)).toEqual([]);
  });

  it("an exchange with commits null older than the match does not matter", async () => {
    const s = await setup();
    const { client, db } = s;
    const { run } = await closed(client, null);
    const later = await messageTurn(client, db, run, [commit("Store the runs", ["src/app.ts"])]);
    const finding = await findingOn(s, run, "src/app.ts");
    await client.findings.answer(finding.id, fix(run.id));
    expect((await labelsOf(db)).map((l) => l.exchangeId)).toEqual([later.id]);
  });

  it("an exchange that ended after the finding was made does not match", async () => {
    const s = await setup();
    const { client, db } = s;
    const { run } = await closed(client, [commit("Store the runs", ["docs/a.md"])]);
    const finding = await findingOn(s, run, "src/app.ts");
    await messageTurn(client, db, run, [commit("Fix the finding", ["src/app.ts"])]);
    await client.findings.answer(finding.id, fix(run.id));
    expect(await labelsOf(db)).toEqual([]);
  });

  it("writes no label when no exchange matches the path", async () => {
    const s = await setup();
    const { client, db } = s;
    const { run } = await closed(client, [commit("Store the runs", ["src/other.ts"])]);
    const finding = await findingOn(s, run, "src/app.ts");
    const answered = await client.findings.answer(finding.id, fix(run.id));
    expect(answered.status).toBe("answered");
    expect(await labelsOf(db)).toEqual([]);
  });

  it("writes no label for an answer or a file triage", async () => {
    const s = await setup();
    const { client, db } = s;
    const { run } = await closed(client, [commit("Store the runs", ["src/app.ts"])]);
    const finding = await findingOn(s, run, "src/app.ts");
    await client.findings.answer(finding.id, { triage: "answer", body: "Intended.", authorRunId: run.id });
    await client.findings.answer(finding.id, { triage: "file", body: "Later.", linkedIssue: "WT-7", authorRunId: run.id });
    expect(await labelsOf(db)).toEqual([]);
  });

  it("a second fix answer on the same finding writes no second label", async () => {
    const s = await setup();
    const { client, db } = s;
    const { run } = await closed(client, [commit("Store the runs", ["src/app.ts"])]);
    const finding = await findingOn(s, run, "src/app.ts");
    await client.findings.answer(finding.id, fix(run.id));
    await client.findings.verdict(finding.id, { verdict: "disputed", body: "Not yet.", authorRunId: run.id });
    await client.findings.answer(finding.id, fix(run.id));
    expect(await labelsOf(db)).toHaveLength(1);
  });

  it("a mark and a finding label on the same exchange live side by side", async () => {
    const s = await setup();
    const { client } = s;
    const { run, exchange } = await closed(client, [commit("Store the runs", ["src/app.ts"])]);
    const mark = await client.exchanges.putMark(exchange.id, { value: "right" });
    const finding = await findingOn(s, run, "src/app.ts");
    await client.findings.answer(finding.id, fix(run.id));
    await client.exchanges.clearMark(exchange.id);
    const labels = await client.runs.labels(run.id);
    expect(labels.map((l) => l.source)).toEqual(["finding"]);
    expect(labels[0]!.id).not.toBe(mark.id);
  });
});

describe("the team check of the exchange routes", () => {
  it("gives 403 to a token of another team than the run of the exchange, 404 for an unknown exchange, and passes the team of the run", async () => {
    const { call, client, db } = await setup();
    const { run, exchange } = await closed(client);
    const ns = (await call("POST", "/team-tokens", { team: "NS" })).body.token as string;
    const wt = (await call("POST", "/team-tokens", { team: "WT" })).body.token as string;
    const forNs = { status: 403, body: { error: "the token is for team NS" } };
    expect(await call("PUT", `/exchanges/${exchange.id}/mark`, { value: "right" }, ns)).toEqual(forNs);
    expect(await call("DELETE", `/exchanges/${exchange.id}/mark`, undefined, ns)).toEqual(forNs);
    expect(await call("GET", `/runs/${run.id}/labels`, undefined, ns)).toEqual(forNs);
    expect(await labelsOf(db)).toEqual([]);
    expect((await call("PUT", "/exchanges/nope/mark", { value: "right" }, ns)).status).toBe(404);
    expect((await call("PUT", `/exchanges/${exchange.id}/mark`, { value: "right" }, wt)).status).toBe(200);
    expect((await call("GET", `/runs/${run.id}/labels`, undefined, wt)).body).toHaveLength(1);
    expect((await call("DELETE", `/exchanges/${exchange.id}/mark`, undefined, wt)).status).toBe(204);
  });
});
