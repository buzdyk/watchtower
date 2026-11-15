import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { findings, reviews, runs, watches } from "../src/db/schema.ts";
import { agentRun, answerInput, findingInput, issueInput, questionInput, reviewInput, setup } from "./helpers.ts";

// No route starts a review run yet, so the test writes it to the store, in the watch of the author run.
async function reviewRun(db: Awaited<ReturnType<typeof setup>>["db"], author: { watchId: string | null; issue: string | null }) {
  const at = new Date().toISOString();
  const [reviewer] = await db
    .insert(runs)
    .values({ id: randomUUID(), watchId: author.watchId, issue: author.issue, kind: "handoff", status: "running", createdAt: at, updatedAt: at, statusAt: at })
    .returning({ id: runs.id });
  return reviewer!.id;
}

// A node of the plan of EXPLAIN (FORMAT JSON).
type Plan = { "Relation Name"?: string; "Actual Loops": number; Plans?: Plan[] };
const scansOf = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(scansOf)];

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

const watch = (id: string, issue: string | null, doneAt: string | null) => ({
  id,
  issue,
  team: "WT",
  createdAt: "2026-10-01T00:00:00.000Z",
  doneAt,
});

describe("done", () => {
  it("lists the done watches and the closed issues without a watch, newest first", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([
      issueInput({ key: "WT-1", status: "Todo" }),
      issueInput({ key: "WT-2", status: "Done", closedAt: "2026-10-03T00:00:00.000Z" }),
      // A closed status with no closedAt sorts by its updatedAt.
      issueInput({ key: "WT-3", status: "Canceled", updatedAt: "2026-10-05T00:00:00.000Z" }),
      // A team's own completed status: closed by its closedAt.
      issueInput({ key: "WT-4", status: "Released", closedAt: "2026-10-02T00:00:00.000Z" }),
      // Closed, but it has a watch: the watch row stands for it.
      issueInput({ key: "WT-5", status: "Done", closedAt: "2026-10-06T00:00:00.000Z" }),
    ]);
    await db
      .insert(watches)
      .values([
        watch("00000000-0000-4000-8000-000000000001", "WT-5", "2026-10-04T00:00:00.000Z"),
        watch("00000000-0000-4000-8000-000000000002", null, "2026-10-07T00:00:00.000Z"),
        watch("00000000-0000-4000-8000-000000000003", "WT-1", null),
      ]);

    const rows = await client.done.list();
    expect(rows.map((r) => (r.kind === "watch" ? r.watch.id : r.issue.key))).toEqual([
      "00000000-0000-4000-8000-000000000002",
      "WT-3",
      "00000000-0000-4000-8000-000000000001",
      "WT-2",
      "WT-4",
    ]);
  });

  // WT-2 is not in the issue store, so its row has no title of the issue.
  it("gives a done watch row the title of its issue, the kind of its first run and its run count, and no prompt and no message count", async () => {
    const { client, call } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1", status: "In Progress", title: "Store the runs" })]);
    const withIssue = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(withIssue.run.id, { status: "done" });
    const dev = await client.runs.create({ watchId: withIssue.watch.id, kind: "dev" });
    await client.runs.update(dev.id, { status: "done" });
    await client.watches.done(withIssue.watch.id);
    const other = await client.watches.create({ issue: "WT-2", prompt: "Look at the logs" });
    await client.runs.addMessage(other.run.id, { text: "The runner stops." });
    await client.runs.update(other.run.id, { status: "done" });
    await client.watches.done(other.watch.id);

    const rows = await client.done.list();
    const byId = new Map(rows.flatMap((r) => (r.kind === "watch" ? [[r.watch.id, r.watch] as const] : [])));
    expect(byId.get(withIssue.watch.id)).toMatchObject({
      issue: "WT-1",
      issueTitle: "Store the runs",
      issueStatus: "In Progress",
      firstRunKind: "scoping",
      ops: null,
      runCount: 2,
    });
    expect(byId.get(other.watch.id)).toMatchObject({ issue: "WT-2", issueTitle: null, issueStatus: null, firstRunKind: "scoping", ops: null, runCount: 1 });
    // No page reads the prompt of the first run or a count of the messages of a done watch. The body of the api, not
    // the client: the parse of the client drops a key that the contract does not have.
    const { body } = await call("GET", "/done");
    for (const row of body as { kind: string; watch?: object }[]) {
      expect(row.watch ?? {}).not.toHaveProperty("prompt");
      expect(row.watch ?? {}).not.toHaveProperty("messageCount");
    }
  });

  // The first arm that matches wins: a merge before a left-team end, a run before a done_by of watchtower.
  it("gives each done watch how it became done, in the order of the watch-done event of the feed", async () => {
    const { client, db } = await setup();
    const at = "2026-10-04T00:00:00.000Z";
    const earlier = "2026-10-03T00:00:00.000Z";
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    await db.insert(watches).values([
      { ...watch(id(1), "WT-1", at), mergeDoneAt: at, doneBy: "watchtower", doneReason: "left-team" },
      { ...watch(id(2), null, at), doneBy: "watchtower" },
      { ...watch(id(3), null, at), doneBy: "watchtower" },
      { ...watch(id(4), "WT-4", at), mergeDoneAt: earlier, doneBy: "watchtower", doneReason: "left-team" },
      { ...watch(id(5), "WT-5", at), doneBy: "watchtower" },
      // A Mark done after a reopen of a merged watch, and a done watch from before done_by.
      { ...watch(id(6), "WT-6", at), mergeDoneAt: earlier, doneBy: "user" },
      watch(id(7), "WT-7", at),
    ]);
    // An ops run that ended at done_at by its status_at, and a check run that ended at done_at by its updated_at.
    await db.insert(runs).values([
      { id: randomUUID(), watchId: id(2), kind: "ops", status: "done", createdAt: earlier, updatedAt: "2026-10-05T00:00:00.000Z", statusAt: at },
      { id: randomUUID(), watchId: id(3), kind: "check", status: "done", createdAt: earlier, updatedAt: at, statusAt: earlier },
      // A dev run that ended at done_at does not end the watch.
      { id: randomUUID(), watchId: id(5), issue: "WT-5", kind: "dev", status: "done", createdAt: earlier, updatedAt: at, statusAt: at },
    ]);

    const rows = await client.done.list();
    const how = new Map(rows.flatMap((r) => (r.kind === "watch" ? [[r.watch.id, r.watch.doneHow] as const] : [])));
    expect(Object.fromEntries(how)).toEqual({
      [id(1)]: "merge",
      [id(2)]: "run",
      [id(3)]: "run",
      [id(4)]: "left-team",
      [id(5)]: "no-work",
      [id(6)]: "user",
      [id(7)]: "user",
    });
  });

  it("gives an ops watch row its action, its status and the tag of its release", async () => {
    const { client } = await setup();
    const { run: restart } = await client.ops.start({ action: "runner", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(restart.id, { status: "failed", error: "exit 1" });
    const { run } = await client.ops.start({ action: "release", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    const release = await client.releases.finish(run.id, { status: "done", sha: "a".repeat(40), failedStep: null, prs: [] });
    await client.runs.update(run.id, { status: "done" });
    const byIdOf = async () =>
      new Map((await client.done.list()).flatMap((r) => (r.kind === "watch" ? [[r.watch.id, r.watch] as const] : [])));

    // The publish check of the runner gives the tag after the watch is done.
    const before = await byIdOf();
    expect(before.get(restart.watchId!)).toMatchObject({ firstRunKind: "ops", ops: { action: "runner", status: "failed", tag: null } });
    expect(before.get(run.watchId!)).toMatchObject({ firstRunKind: "ops", ops: { action: "release", status: "done", tag: null } });
    await client.releases.publish(release.id, {
      tag: "release-1",
      githubUrl: "https://github.com/buzdyk/watchtower/releases/tag/release-1",
      commentedIssues: [],
      done: true,
      error: null,
    });
    expect((await byIdOf()).get(run.watchId!)).toMatchObject({ ops: { action: "release", status: "done", tag: "release-1" } });
  });

  it("gives an issue row only the fields that the list shows", async () => {
    const { call, client } = await setup();
    await client.issues.upsert([
      issueInput({ key: "WT-2", status: "Done", closedAt: "2026-10-03T00:00:00.000Z", description: "Long text." }),
    ]);
    const { status, body } = await call("GET", "/done");
    expect(status).toBe(200);
    expect(body).toEqual([
      {
        kind: "issue",
        issue: {
          key: "WT-2",
          title: "Sync the issues",
          status: "Done",
          prs: [],
          closedAt: "2026-10-03T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
        },
      },
    ]);
  });

  it("returns limit rows at most, the newest", async () => {
    const { client, db } = await setup();
    await client.issues.upsert(
      [1, 2, 3].map((n) => issueInput({ key: `WT-${n}`, status: "Done", closedAt: `2026-10-0${n}T00:00:00.000Z` })),
    );
    await db.insert(watches).values([watch("00000000-0000-4000-8000-000000000001", null, "2026-10-02T12:00:00.000Z")]);
    const rows = await client.done.list({ limit: 2 });
    expect(rows.map((r) => (r.kind === "watch" ? "watch" : r.issue.key))).toEqual(["WT-3", "watch"]);
  });

  it("reads the facts of only limit done watches, and gives the newest with their facts", async () => {
    const sent: { query: string; params: unknown[] }[] = [];
    const { client, db } = await setup({ logger: { logQuery: (query, params) => sent.push({ query, params }) } });
    const ids: string[] = [];
    for (const n of [1, 2, 3, 4, 5]) {
      const other = await client.watches.create({ issue: `WT-${n}`, prompt: `Look at log ${n}` });
      await client.runs.addMessage(other.run.id, { text: "The runner stops." });
      await client.runs.update(other.run.id, { status: "done" });
      await client.watches.done(other.watch.id);
      ids.push(other.watch.id);
    }

    sent.length = 0;
    const rows = await client.done.list({ limit: 2 });
    expect(rows).toMatchObject([
      { kind: "watch", watch: { id: ids[4], firstRunKind: "scoping", runCount: 1 } },
      { kind: "watch", watch: { id: ids[3], firstRunKind: "scoping", runCount: 1 } },
    ]);
    // Each scan of runs in the plan of the read of the watches runs once for each of the limit watches at most, not
    // once for each done watch or for each pair of a watch and a run.
    const read = sent.find(({ query }) => query.includes('"first_run"'));
    expect(read).toBeDefined();
    const [explained] = (await db.$client.query<{ "QUERY PLAN": [{ Plan: Plan }] }>(`explain (analyze, format json) ${read!.query}`, read!.params)).rows;
    const scans = scansOf(explained!["QUERY PLAN"][0].Plan).filter((p) => p["Relation Name"] === "runs");
    expect(scans.length).toBeGreaterThan(0);
    for (const scan of scans) expect(scan["Actual Loops"]).toBeLessThanOrEqual(2);
  });

  it("returns 400 on a limit that is not a number from 1 to 1000", async () => {
    const { call } = await setup();
    expect((await call("GET", "/done?limit=1000")).status).toBe(200);
    for (const limit of ["0", "1001", "x"]) {
      expect((await call("GET", `/done?limit=${limit}`)).status).toBe(400);
    }
  });
});

// An answer whose wakeup the runner has not acked keeps the watch from done.
describe("mark done with an answer that waits", () => {
  it("returns 409 while a question-answered wakeup of a run of the watch has no ack", async () => {
    const { client } = await setup();
    const run = await agentRun(client, "WT-1");
    const question = await client.questions.create(questionInput(run.id));
    await client.questions.answer(question.id, { optionKey: "a", text: null });
    await client.runs.update(run.id, { status: "done" });
    expect(await errorOf(client.watches.done(run.watchId!))).toMatchObject({
      status: 409,
      body: { error: "an answer waits for its run" },
    });
    expect((await client.watches.get(run.watchId!)).doneAt).toBeNull();
  });

  it("gives answerWaits on the watch while the wakeup has no ack, and not after the ack", async () => {
    const { client } = await setup();
    const run = await agentRun(client, "WT-1");
    const question = await client.questions.create(questionInput(run.id));
    expect((await client.watches.get(run.watchId!)).answerWaits).toBe(false);
    await client.questions.answer(question.id, { optionKey: "a", text: null });
    await client.runs.update(run.id, { status: "done" });
    expect((await client.watches.get(run.watchId!)).answerWaits).toBe(true);
    for (const w of await client.wakeups.pending({ team: "WT" })) await client.wakeups.ack(w.id);
    expect((await client.watches.get(run.watchId!)).answerWaits).toBe(false);
    expect((await client.watches.done(run.watchId!)).doneAt).not.toBeNull();
  });

  it("returns 409 while a review-answered wakeup of a run of the watch has no ack", async () => {
    const { client, db } = await setup();
    const author = await client.runs.update((await agentRun(client, "WT-1")).id, { status: "done" });
    const reviewer = await reviewRun(db, author);
    const review = await client.reviews.create(reviewInput(reviewer));
    const finding = await client.reviews.addFinding(review.id, { ...findingInput("B1"), severity: "blocking" });
    await client.findings.answer(finding.id, { ...answerInput(author.id), triage: "answer" });
    await client.runs.update(reviewer, { status: "done" });
    expect(await errorOf(client.watches.done(author.watchId!))).toMatchObject({
      status: 409,
      body: { error: "an answer waits for its run" },
    });
    expect((await client.watches.get(author.watchId!)).doneAt).toBeNull();
  });

  it("sets doneAt once every answer wakeup has an ack, and an answer in another watch does not block", async () => {
    const { client } = await setup();
    const run = await agentRun(client, "WT-1");
    const other = await agentRun(client, "WT-2");
    for (const r of [run, other]) {
      const question = await client.questions.create(questionInput(r.id));
      await client.questions.answer(question.id, { optionKey: "a", text: null });
    }
    const [mine] = (await client.wakeups.pending({ team: "WT" })).filter((w) => w.runId === run.id);
    await client.wakeups.ack(mine!.id);
    await client.runs.update(run.id, { status: "done" });
    expect((await client.watches.done(run.watchId!)).doneAt).not.toBeNull();
  });
});

describe("mark done with an open finding", () => {
  it("returns 409 while a review of a run of the watch has a finding with no answer", async () => {
    const { client, db } = await setup();
    const author = await client.runs.update((await agentRun(client, "WT-1")).id, { status: "done" });
    const reviewer = await reviewRun(db, author);
    const review = await client.reviews.create(reviewInput(reviewer));
    await client.reviews.addFinding(review.id, { ...findingInput("B1"), severity: "blocking" });
    await client.runs.update(reviewer, { status: "done" });
    expect(await errorOf(client.watches.done(author.watchId!))).toMatchObject({
      status: 409,
      body: { error: "a review of the watch has an open finding" },
    });
    expect((await client.watches.get(author.watchId!)).doneAt).toBeNull();
  });

  it("sets doneAt once every finding has an answer and the review-answered wakeup has an ack", async () => {
    const { client, db } = await setup();
    const author = await client.runs.update((await agentRun(client, "WT-1")).id, { status: "done" });
    const reviewer = await reviewRun(db, author);
    const review = await client.reviews.create(reviewInput(reviewer));
    const one = await client.reviews.addFinding(review.id, { ...findingInput("B1"), severity: "blocking" });
    const two = await client.reviews.addFinding(review.id, { ...findingInput("N1"), severity: "non-blocking" });
    await client.runs.update(reviewer, { status: "done" });
    await client.findings.answer(one.id, { ...answerInput(author.id), triage: "answer" });
    expect(await errorOf(client.watches.done(author.watchId!))).toMatchObject({
      status: 409,
      body: { error: "a review of the watch has an open finding" },
    });
    await client.findings.answer(two.id, { ...answerInput(author.id), triage: "answer" });
    const pending = (await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "review-answered");
    expect(pending).toHaveLength(1);
    await client.wakeups.ack(pending[0]!.id);
    expect((await client.watches.done(author.watchId!)).doneAt).not.toBeNull();
  });

  it("returns 409 while a finding of a review of the watch is disputed", async () => {
    const { client, db } = await setup();
    const author = await client.runs.update((await agentRun(client, "WT-1")).id, { status: "done" });
    const reviewer = await reviewRun(db, author);
    const review = await client.reviews.create(reviewInput(reviewer));
    const finding = await client.reviews.addFinding(review.id, { ...findingInput("B1"), severity: "blocking" });
    await client.findings.answer(finding.id, { ...answerInput(author.id), triage: "answer" });
    const pending = (await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "review-answered");
    await client.wakeups.ack(pending[0]!.id);
    await client.findings.verdict(finding.id, { verdict: "disputed", body: "Not fixed.", authorRunId: reviewer });
    await client.runs.update(reviewer, { status: "done" });
    expect((await client.findings.get(finding.id)).answers).toHaveLength(1);
    expect(await errorOf(client.watches.done(author.watchId!))).toMatchObject({
      status: 409,
      body: { error: "a review of the watch has an open finding" },
    });
    expect((await client.watches.get(author.watchId!)).doneAt).toBeNull();
  });

  // The author answers again before the runner gives it the dispute: the finding is not open, but the wakeup waits.
  it("returns 409 while a review-disputed wakeup of a run of the watch has no ack", async () => {
    const { client, db } = await setup();
    const author = await client.runs.update((await agentRun(client, "WT-1")).id, { status: "done" });
    const reviewer = await reviewRun(db, author);
    const review = await client.reviews.create(reviewInput(reviewer));
    const finding = await client.reviews.addFinding(review.id, { ...findingInput("B1"), severity: "blocking" });
    await client.findings.answer(finding.id, { ...answerInput(author.id), triage: "answer" });
    const answered = (await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "review-answered");
    await client.wakeups.ack(answered[0]!.id);
    await client.findings.verdict(finding.id, { verdict: "disputed", body: "Not fixed.", authorRunId: reviewer });
    await client.findings.answer(finding.id, { ...answerInput(author.id), triage: "answer" });
    await client.runs.update(reviewer, { status: "done" });
    expect(await errorOf(client.watches.done(author.watchId!))).toMatchObject({
      status: 409,
      body: { error: "an answer waits for its run" },
    });
    expect((await client.watches.get(author.watchId!)).answerWaits).toBe(true);
    const disputed = (await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "review-disputed");
    expect(disputed).toHaveLength(1);
    await client.wakeups.ack(disputed[0]!.id);
    expect((await client.watches.done(author.watchId!)).doneAt).not.toBeNull();
  });

  it("does not block on a finding with no answer in a review of a run of another watch", async () => {
    const { client, db } = await setup();
    const author = await client.runs.update((await agentRun(client, "WT-1")).id, { status: "done" });
    const other = await client.runs.update((await agentRun(client, "WT-2")).id, { status: "done" });
    const reviewer = await reviewRun(db, other);
    const review = await client.reviews.create(reviewInput(reviewer));
    await client.reviews.addFinding(review.id, { ...findingInput("B1"), severity: "blocking" });
    await client.runs.update(reviewer, { status: "done" });
    expect((await client.watches.done(author.watchId!)).doneAt).not.toBeNull();
  });
});

// A later round on the same repo and PR replaces an earlier round for Mark done, as in the merge check of the runner.
describe("mark done with an open finding in an earlier round", () => {
  // The author run, and a done reviewer run with a round on the PR that has an open finding.
  async function openRound() {
    const t = await setup();
    const author = await t.client.runs.update((await agentRun(t.client, "WT-1")).id, { status: "done" });
    const reviewer = await reviewRun(t.db, author);
    const review = await t.client.reviews.create(reviewInput(reviewer));
    await t.client.reviews.addFinding(review.id, { ...findingInput("B1"), severity: "blocking" });
    await t.client.runs.update(reviewer, { status: "done" });
    return { ...t, author, reviewer, review };
  }

  // A later round of a done reviewer run of the watch, with an open finding when finding is set.
  async function laterRound(t: Awaited<ReturnType<typeof openRound>>, input: { repo?: string; pr?: number; finding?: boolean } = {}) {
    const { finding, ...round } = input;
    const reviewer = await reviewRun(t.db, t.author);
    const review = await t.client.reviews.create({ ...reviewInput(reviewer), ...round });
    if (finding) await t.client.reviews.addFinding(review.id, { ...findingInput("B1"), severity: "blocking" });
    await t.client.runs.update(reviewer, { status: "done" });
    return review;
  }

  it("returns 409 while the newest round of the PR has an open finding", async () => {
    const t = await openRound();
    expect(await errorOf(t.client.watches.done(t.author.watchId!))).toMatchObject({
      status: 409,
      body: { error: "a review of the watch has an open finding" },
    });
  });

  it("does not block on the finding when a later round exists on the same repo and PR", async () => {
    const t = await openRound();
    await laterRound(t);
    expect((await t.client.watches.done(t.author.watchId!)).doneAt).not.toBeNull();
  });

  it("does not block on the finding when the repo of the later round differs only in letter case", async () => {
    const t = await openRound();
    await laterRound(t, { repo: "Buzdyk/Rental-Ledger" });
    expect((await t.client.watches.done(t.author.watchId!)).doneAt).not.toBeNull();
  });

  it("returns 409 when the later round is only on another PR", async () => {
    const t = await openRound();
    await laterRound(t, { pr: 8 });
    expect(await errorOf(t.client.watches.done(t.author.watchId!))).toMatchObject({
      status: 409,
      body: { error: "a review of the watch has an open finding" },
    });
  });

  it("does not block on the finding of the newest round when its reviewer run is stopped", async () => {
    const t = await openRound();
    await t.db.update(runs).set({ stoppedAt: new Date().toISOString() }).where(eq(runs.id, t.reviewer));
    expect((await t.client.watches.done(t.author.watchId!)).doneAt).not.toBeNull();
  });

  it("returns 409 when the newest round has an open finding too", async () => {
    const t = await openRound();
    await laterRound(t, { finding: true });
    expect(await errorOf(t.client.watches.done(t.author.watchId!))).toMatchObject({
      status: 409,
      body: { error: "a review of the watch has an open finding" },
    });
  });

  // Two rounds with the same createdAt: the round with the higher seq is the later round.
  async function sameTime(t: Awaited<ReturnType<typeof openRound>>, input: { finding?: boolean } = {}) {
    const later = await laterRound(t, input);
    await t.db.update(reviews).set({ createdAt: "2026-10-01T00:00:00.000Z" }).where(inArray(reviews.id, [t.review.id, later.id]));
    return later;
  }

  it("does not block on the finding of the round with the lower seq when the two rounds have the same createdAt", async () => {
    const t = await openRound();
    await sameTime(t);
    expect((await t.client.watches.done(t.author.watchId!)).doneAt).not.toBeNull();
  });

  it("returns 409 when only the round with the higher seq has an open finding and the two rounds have the same createdAt", async () => {
    const t = await openRound();
    await t.db.delete(findings).where(eq(findings.reviewId, t.review.id));
    await sameTime(t, { finding: true });
    expect(await errorOf(t.client.watches.done(t.author.watchId!))).toMatchObject({
      status: 409,
      body: { error: "a review of the watch has an open finding" },
    });
  });
});
