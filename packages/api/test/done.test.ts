import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { messages, runs, watches } from "../src/db/schema.ts";
import { agentRun, answerInput, findingInput, issueInput, questionInput, reviewInput, scopingWatchWithoutIssue, setup } from "./helpers.ts";

// No route starts a review run yet, so the test writes it to the store, in the watch of the author run.
async function reviewRun(db: Awaited<ReturnType<typeof setup>>["db"], author: { watchId: string | null; issue: string | null }) {
  const at = new Date().toISOString();
  const [reviewer] = await db
    .insert(runs)
    .values({ id: randomUUID(), watchId: author.watchId, issue: author.issue, kind: "review", status: "running", createdAt: at, updatedAt: at })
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

  // A watch without an issue is from before chats (ADR 0038): the test writes it to the store.
  it("gives a done watch row the title of its issue and the prompt of its first run, also without an issue", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1", status: "Todo", title: "Store the runs" })]);
    const withIssue = await client.watches.create({ issue: "WT-1" });
    const chat = await scopingWatchWithoutIssue(client, db, "Look at the logs");
    for (const { watch, run } of [withIssue, chat]) {
      await client.runs.update(run.id, { status: "done" });
      // A later run has another prompt: the row keeps the prompt of the first run.
      const later = await client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Again" });
      await client.runs.update(later.id, { status: "done" });
      await client.watches.done(watch.id);
    }

    const rows = await client.done.list();
    const byId = new Map(rows.flatMap((r) => (r.kind === "watch" ? [[r.watch.id, r.watch] as const] : [])));
    expect(byId.get(withIssue.watch.id)).toMatchObject({ issue: "WT-1", issueTitle: "Store the runs", prompt: "" });
    expect(byId.get(chat.watch.id)).toMatchObject({ issue: null, issueTitle: null, prompt: "Look at the logs" });
  });

  it("gives a done watch row the kind of its first run, its run count and its message count", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1", status: "In Progress", title: "Store the runs" })]);
    const withIssue = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(withIssue.run.id, { status: "done" });
    const dev = await client.runs.create({ watchId: withIssue.watch.id, kind: "implementation" });
    await client.runs.update(dev.id, { status: "done" });
    await client.watches.done(withIssue.watch.id);
    const chat = await scopingWatchWithoutIssue(client, db, "Look at the logs");
    await client.runs.addMessage(chat.run.id, { text: "The runner stops." });
    // A subagent message does not count.
    await client.runs.addMessage(chat.run.id, { text: "Read the log.", subagent: { id: "toolu_1", label: "Explore" } });
    await client.runs.update(chat.run.id, { status: "done" });
    await client.watches.done(chat.watch.id);

    const rows = await client.done.list();
    const byId = new Map(rows.flatMap((r) => (r.kind === "watch" ? [[r.watch.id, r.watch] as const] : [])));
    expect(byId.get(withIssue.watch.id)).toMatchObject({ issueStatus: "In Progress", firstRunKind: "scoping", ops: null, runCount: 2 });
    // The prompt of the run and the message of the main agent, as the watch page shows them.
    expect(byId.get(chat.watch.id)).toMatchObject({ issueStatus: null, firstRunKind: "scoping", ops: null, runCount: 1, messageCount: 2 });
  });

  it("counts the prompt of each run in the message count of a done watch without an issue, and not an empty prompt", async () => {
    const { client, db } = await setup();
    const chat = await scopingWatchWithoutIssue(client, db, "Look at the logs");
    await client.runs.update(chat.run.id, { status: "done" });
    // A run with a prompt of only white space: the watch page does not show it. The api takes no such run for a
    // watch without an issue, so the test writes it to the store.
    const at = new Date().toISOString();
    await db
      .insert(runs)
      .values({ id: randomUUID(), watchId: chat.watch.id, issue: null, kind: "scoping", status: "done", prompt: " \n\t ", createdAt: at, updatedAt: at });
    await client.watches.done(chat.watch.id);

    const [row] = await client.done.list();
    expect(row).toMatchObject({ kind: "watch", watch: { id: chat.watch.id, runCount: 2, messageCount: 1 } });
  });

  it("does not count a withdrawn message in the message count of a done watch without an issue", async () => {
    const { client, db } = await setup();
    const chat = await scopingWatchWithoutIssue(client, db, "Look at the logs");
    await client.runs.addMessage(chat.run.id, { text: "The runner stops." });
    await client.runs.update(chat.run.id, { status: "done" });
    const withdrawn = await client.watches.addMessage(chat.watch.id, { text: "Fix it here." });
    await db.update(messages).set({ withdrawnAt: new Date().toISOString() }).where(eq(messages.id, withdrawn.id));
    await client.watches.done(chat.watch.id);

    const [row] = await client.done.list();
    expect(row).toMatchObject({ kind: "watch", watch: { id: chat.watch.id, messageCount: 2 } });
  });

  it("gives an ops watch row its action, its status and the tag of its release", async () => {
    const { client } = await setup();
    const { run: restart } = await client.ops.start({ action: "runner" });
    await client.runs.claim({ kind: "ops" });
    await client.runs.update(restart.id, { status: "failed", error: "exit 1" });
    const { run } = await client.ops.start({ action: "release" });
    await client.runs.claim({ kind: "ops" });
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
      const chat = await scopingWatchWithoutIssue(client, db, `Look at log ${n}`);
      await client.runs.addMessage(chat.run.id, { text: "The runner stops." });
      await client.runs.update(chat.run.id, { status: "done" });
      await client.watches.done(chat.watch.id);
      ids.push(chat.watch.id);
    }

    sent.length = 0;
    const rows = await client.done.list({ limit: 2 });
    expect(rows).toMatchObject([
      { kind: "watch", watch: { id: ids[4], prompt: "Look at log 5", firstRunKind: "scoping", runCount: 1, messageCount: 2 } },
      { kind: "watch", watch: { id: ids[3], prompt: "Look at log 4", firstRunKind: "scoping", runCount: 1, messageCount: 2 } },
    ]);
    // Each scan of runs and of messages in the plan of the read of the watches runs once for each of the limit
    // watches at most, not once for each done watch or for each pair of a watch and a run.
    const read = sent.find(({ query }) => query.includes('"first_run"'));
    expect(read).toBeDefined();
    const [explained] = (await db.$client.query<{ "QUERY PLAN": [{ Plan: Plan }] }>(`explain (analyze, format json) ${read!.query}`, read!.params)).rows;
    const scans = scansOf(explained!["QUERY PLAN"][0].Plan).filter((p) => p["Relation Name"] === "runs" || p["Relation Name"] === "messages");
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
    for (const w of await client.wakeups.pending()) await client.wakeups.ack(w.id);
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
    const [mine] = (await client.wakeups.pending()).filter((w) => w.runId === run.id);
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
    const pending = (await client.wakeups.pending()).filter((w) => w.reason === "review-answered");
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
    const pending = (await client.wakeups.pending()).filter((w) => w.reason === "review-answered");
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
    const answered = (await client.wakeups.pending()).filter((w) => w.reason === "review-answered");
    await client.wakeups.ack(answered[0]!.id);
    await client.findings.verdict(finding.id, { verdict: "disputed", body: "Not fixed.", authorRunId: reviewer });
    await client.findings.answer(finding.id, { ...answerInput(author.id), triage: "answer" });
    await client.runs.update(reviewer, { status: "done" });
    expect(await errorOf(client.watches.done(author.watchId!))).toMatchObject({
      status: 409,
      body: { error: "an answer waits for its run" },
    });
    expect((await client.watches.get(author.watchId!)).answerWaits).toBe(true);
    const disputed = (await client.wakeups.pending()).filter((w) => w.reason === "review-disputed");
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
