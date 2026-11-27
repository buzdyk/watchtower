import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { asc, eq, max } from "drizzle-orm";
import { findingAnswers, reviews, runs, wakeups } from "../src/db/schema.ts";
import { agentRun, answerInput, findingInput, reviewInput, setup } from "./helpers.ts";

afterEach(() => {
  vi.useRealTimers();
});

// The author opened the PR in its run and ended. The reviewer is a run of kind handoff in the same watch.
async function withReview() {
  const ctx = await setup();
  const author = await ctx.client.runs.update((await agentRun(ctx.client)).id, { status: "done" });
  await ctx.client.watches.setPr(author.watchId!, { prUrl: "https://github.com/buzdyk/rental-ledger/pull/7" });
  const at = new Date().toISOString();
  const [reviewer] = await ctx.db
    .insert(runs)
    .values({ id: randomUUID(), watchId: author.watchId, issue: author.issue, kind: "handoff", status: "running", createdAt: at, updatedAt: at, statusAt: at })
    .returning({ id: runs.id });
  if (!reviewer) throw new Error("no reviewer run");
  const review = (await ctx.call("POST", "/reviews", reviewInput(reviewer.id))).body;
  return { ...ctx, reviewer, author, review };
}

describe("reviews", () => {
  it("creates a review and returns it with its findings", async () => {
    const { call, review, reviewer } = await withReview();
    expect(review).toMatchObject({ ...reviewInput(reviewer.id), findings: [] });

    const finding = await call("POST", `/reviews/${review.id}/findings`, findingInput("B1"));
    expect(finding.status).toBe(201);
    expect(finding.body).toMatchObject({
      reviewId: review.id,
      label: "B1",
      side: "RIGHT",
      endLine: null,
      pinningTest: null,
      status: "open",
      answers: [],
    });

    const got = (await call("GET", `/reviews/${review.id}`)).body;
    expect(got.findings).toEqual([finding.body]);
  });

  it("returns 201 for a handoff reviewer run, and 403 with no row for a run of each other kind of a watch", async () => {
    const { call, db, reviewer, author } = await withReview();
    expect((await call("POST", "/reviews", { ...reviewInput(reviewer.id), pr: 8 })).status).toBe(201);
    for (const kind of ["dev", "scoping", "merge", "answer", "review", null] as const) {
      await db.update(runs).set({ kind }).where(eq(runs.id, author.id));
      const res = await call("POST", "/reviews", { ...reviewInput(author.id), pr: 9 });
      expect(res, String(kind)).toEqual({ status: 403, body: { error: "only a handoff run opens a review round" } });
    }
    expect(await db.select({ id: reviews.id }).from(reviews).where(eq(reviews.pr, 9))).toEqual([]);
  });

  it("returns 404 for an unknown reviewer run or review", async () => {
    const { call } = await setup();
    expect((await call("POST", "/reviews", reviewInput("missing"))).status).toBe(404);
    expect((await call("GET", "/reviews/missing")).status).toBe(404);
    expect((await call("POST", "/reviews/missing/findings", findingInput("B1"))).status).toBe(404);
  });

  it("rejects a bad repo and a duplicate label", async () => {
    const { call, review, reviewer } = await withReview();
    const bad = await call("POST", "/reviews", { ...reviewInput(reviewer.id), repo: "no-owner" });
    expect(bad.status).toBe(400);
    expect(bad.body.issues[0].path).toBe("repo");

    await call("POST", `/reviews/${review.id}/findings`, findingInput("N1"));
    expect((await call("POST", `/reviews/${review.id}/findings`, findingInput("N1"))).status).toBe(409);
  });

  // Only B and N findings go to a round: a prose item (P) or an extraction (E) of the lens stays in the report.
  it("rejects a label that is not B or N", async () => {
    const { call, review } = await withReview();
    for (const label of ["P1", "E1"]) {
      const bad = await call("POST", `/reviews/${review.id}/findings`, findingInput(label));
      expect(bad.status).toBe(400);
      expect(bad.body.issues[0].path).toBe("label");
    }
  });

  // The pr and the line are integer columns of 32 bits.
  it("rejects a pr and a line larger than an integer column", async () => {
    const { call, review, reviewer } = await withReview();
    expect((await call("POST", "/reviews", { ...reviewInput(reviewer.id), pr: 3000000000 })).status).toBe(400);
    expect((await call("GET", "/reviews?pr=3000000000")).status).toBe(400);
    expect((await call("POST", `/reviews/${review.id}/findings`, { ...findingInput("B1"), line: 3000000000 })).status).toBe(400);
    expect((await call("POST", `/reviews/${review.id}/findings`, { ...findingInput("B2"), endLine: 3000000000 })).status).toBe(400);
  });

  it("lists newest first and filters by repo and pr", async () => {
    const { call, review, reviewer } = await withReview();
    const other = (await call("POST", "/reviews", { ...reviewInput(reviewer.id), pr: 8 })).body;
    await call("POST", `/reviews/${other.id}/findings`, findingInput("B1"));

    const list = async (query: string) => (await call("GET", `/reviews${query}`)).body;
    const all = await list("");
    expect(all.map((r: { id: string }) => r.id)).toEqual([other.id, review.id]);
    expect(all[0].findings).toHaveLength(1);
    expect(all[1].findings).toEqual([]);
    expect((await list("?pr=7")).map((r: { id: string }) => r.id)).toEqual([review.id]);
    expect(await list("?repo=someone/else")).toEqual([]);
    expect((await call("GET", "/reviews?pr=abc")).status).toBe(400);
  });

  it("filters by a repeated path: the rounds with a finding on one of the paths, each with all its findings", async () => {
    const { call, client, review, reviewer } = await withReview();
    await call("POST", `/reviews/${review.id}/findings`, { ...findingInput("B1"), path: "src/a.ts" });
    await call("POST", `/reviews/${review.id}/findings`, { ...findingInput("N1"), path: "src/b.ts" });
    const other = (await call("POST", "/reviews", { ...reviewInput(reviewer.id), pr: 8 })).body;
    await call("POST", `/reviews/${other.id}/findings`, { ...findingInput("B1"), path: "src/c.ts" });
    // A round of another repo on the same path.
    const elsewhere = (await call("POST", "/reviews", { ...reviewInput(reviewer.id), repo: "someone/else" })).body;
    await call("POST", `/reviews/${elsewhere.id}/findings`, { ...findingInput("B1"), path: "src/a.ts" });

    const repo = "repo=buzdyk/rental-ledger";
    const ids = async (query: string) => (await call("GET", `/reviews?${query}`)).body.map((r: { id: string }) => r.id);
    const one = (await call("GET", `/reviews?${repo}&path=src/a.ts`)).body;
    expect(one.map((r: { id: string }) => r.id)).toEqual([review.id]);
    expect(one[0].findings.map((f: { path: string }) => f.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(await ids(`${repo}&path=src/a.ts&path=src/c.ts`)).toEqual([other.id, review.id]);
    expect(await ids(`${repo}&pr=7&path=src/c.ts`)).toEqual([]);
    expect(await ids(`${repo}&pr=8&path=src/a.ts&path=src/c.ts`)).toEqual([other.id]);
    // An exact match: no prefix.
    expect(await ids(`${repo}&path=src`)).toEqual([]);
    expect(await ids(`${repo}&path=src/none.ts`)).toEqual([]);
    expect((await client.reviews.list({ repo: "buzdyk/rental-ledger", path: ["src/b.ts", "src/c.ts"] })).map((r) => r.id)).toEqual([other.id, review.id]);
    expect((await call("GET", `/reviews?${repo}&path=`)).status).toBe(400);
  });

  it("client.reviews.list rejects an empty path, and gives no rounds of other paths", async () => {
    const { call, client, review, reviewer } = await withReview();
    await call("POST", `/reviews/${review.id}/findings`, { ...findingInput("B1"), path: "src/a.ts" });
    await call("POST", "/reviews", { ...reviewInput(reviewer.id), pr: 8 });
    // The client rejects before a request: no ApiRequestError, and not the two rounds.
    await expect(client.reviews.list({ repo: "buzdyk/rental-ledger", path: [] })).rejects.toMatchObject({ name: "ZodError" });
    expect(await client.reviews.list({ repo: "buzdyk/rental-ledger", path: ["src/b.ts"] })).toEqual([]);
  });

  it("gives the newest rounds to the limit, and 400 for a limit out of range", async () => {
    const { call, review, reviewer } = await withReview();
    const second = (await call("POST", "/reviews", { ...reviewInput(reviewer.id), pr: 8 })).body;
    const third = (await call("POST", "/reviews", { ...reviewInput(reviewer.id), pr: 9 })).body;
    for (const r of [review, second, third]) await call("POST", `/reviews/${r.id}/findings`, { ...findingInput("B1"), path: "src/a.ts" });

    const ids = async (query: string) => (await call("GET", `/reviews?${query}`)).body.map((r: { id: string }) => r.id);
    const repo = "repo=buzdyk/rental-ledger";
    expect(await ids(`${repo}&path=src/a.ts&limit=2`)).toEqual([third.id, second.id]);
    expect(await ids(`${repo}&path=src/a.ts`)).toEqual([third.id, second.id, review.id]);
    expect(await ids(`${repo}&limit=100`)).toEqual([third.id, second.id, review.id]);
    for (const limit of ["0", "101", "1.5", "abc", ""]) {
      expect((await call("GET", `/reviews?${repo}&path=src/a.ts&limit=${limit}`)).status, limit).toBe(400);
    }
  });

  // GitHub names a repo with no regard to letter case, so the merge check finds the round of a PR URL in another case.
  it("filters by repo with no regard to letter case", async () => {
    const { call, review } = await withReview();
    const repo = (await call("GET", `/reviews/${review.id}`)).body.repo as string;
    const list = (await call("GET", `/reviews?repo=${encodeURIComponent(repo.toUpperCase())}&pr=7`)).body;
    expect(list.map((r: { id: string }) => r.id)).toEqual([review.id]);
  });

  // Postgres does not store U+0000.
  it("returns 400 on U+0000 in a query parameter", async () => {
    const { call } = await setup();
    const { status, body } = await call("GET", "/reviews?repo=a%00/b");
    expect(status).toBe(400);
    expect(body.error).toBe("U+0000 in the path or the query");
  });
});

describe("findings", () => {
  it("gets a finding and adds answers to it", async () => {
    const { call, review, author } = await withReview();
    const finding = (await call("POST", `/reviews/${review.id}/findings`, findingInput("B1"))).body;
    expect((await call("GET", `/findings/${finding.id}`)).body).toEqual(finding);

    const answered = await call("POST", `/findings/${finding.id}/answers`, {
      triage: "fix",
      body: "Fixed.",
      fixedIn: "abc1234",
      pinningTest: "test/app.test.ts",
      authorRunId: author.id,
    });
    expect(answered.status).toBe(201);
    expect(answered.body.status).toBe("answered");
    expect(answered.body.answers).toEqual([
      {
        id: expect.any(String),
        findingId: finding.id,
        triage: "fix",
        body: "Fixed.",
        fixedIn: "abc1234",
        pinningTest: "test/app.test.ts",
        linkedIssue: null,
        extractionId: null,
        extractionStatus: null,
        authorRunId: author.id,
        createdAt: expect.any(String),
      },
    ]);

    const second = (await call("POST", `/findings/${finding.id}/answers`, answerInput(author.id))).body;
    expect(second.answers.map((a: { triage: string }) => a.triage)).toEqual(["fix", "answer"]);
    expect((await call("GET", `/reviews/${review.id}`)).body.findings[0]).toEqual(second);
  });

  it("validates answers and checks the finding and the author", async () => {
    const { call, review, author } = await withReview();
    const finding = (await call("POST", `/reviews/${review.id}/findings`, findingInput("B1"))).body;
    const fixWithoutCommit = { triage: "fix", body: "Fixed.", authorRunId: author.id };
    expect((await call("POST", `/findings/${finding.id}/answers`, fixWithoutCommit)).status).toBe(400);
    expect((await call("POST", "/findings/missing/answers", answerInput(author.id))).status).toBe(404);
    expect((await call("POST", `/findings/${finding.id}/answers`, answerInput("missing"))).status).toBe(404);
    expect((await call("GET", "/findings/missing")).status).toBe(404);
    expect((await call("GET", `/findings/${finding.id}`)).body.status).toBe("open");
  });

  it("files a finding as an extraction, then gives its Linear issue", async () => {
    const { client, call, review, reviewer, author } = await withReview();
    const finding = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N1"))).body;
    const extraction = await client.extractions.record({ runId: reviewer.id, title: "Retry the sync", body: "It stops.", team: "WT" });
    const input = { triage: "file", body: "Filed as an extraction.", extractionId: extraction.id, authorRunId: author.id };

    const answered = await call("POST", `/findings/${finding.id}/answers`, input);
    expect(answered.status).toBe(201);
    expect(answered.body.answers).toEqual([
      expect.objectContaining({ triage: "file", extractionId: extraction.id, linkedIssue: null, extractionStatus: "unfiled" }),
    ]);

    await client.extractions.file(extraction.id);
    expect((await call("GET", `/findings/${finding.id}`)).body.answers[0].linkedIssue).toBeNull();
    await client.extractions.link(extraction.id, { issue: "WT-200" });
    expect((await call("GET", `/findings/${finding.id}`)).body.answers).toEqual([
      expect.objectContaining({ extractionId: extraction.id, linkedIssue: "WT-200" }),
    ]);
    expect((await call("GET", `/reviews/${review.id}`)).body.findings[0].answers[0].linkedIssue).toBe("WT-200");
  });

  it("gives the status of a dropped extraction on the answer", async () => {
    const { client, call, review, reviewer, author } = await withReview();
    const finding = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N1"))).body;
    const extraction = await client.extractions.record({ runId: reviewer.id, title: "Retry the sync", body: "It stops.", team: "WT" });
    const input = { triage: "file", body: "Filed as an extraction.", extractionId: extraction.id, authorRunId: author.id };
    expect((await call("POST", `/findings/${finding.id}/answers`, input)).status).toBe(201);
    await call("POST", `/findings/${finding.id}/answers`, answerInput(author.id));

    await client.extractions.drop(extraction.id);
    const answers = (await call("GET", `/reviews/${review.id}`)).body.findings[0].answers;
    expect(answers).toEqual([
      expect.objectContaining({ extractionId: extraction.id, linkedIssue: null, extractionStatus: "dropped" }),
      expect.objectContaining({ extractionId: null, extractionStatus: null }),
    ]);
  });

  it("rejects a filed answer with an unknown extraction, or with no link", async () => {
    const { call, review, author } = await withReview();
    const finding = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N1"))).body;
    const base = { triage: "file", body: "Filed.", authorRunId: author.id };
    const unknown = await call("POST", `/findings/${finding.id}/answers`, { ...base, extractionId: "missing" });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toContain("extraction");
    expect((await call("POST", `/findings/${finding.id}/answers`, base)).status).toBe(400);
    expect((await call("POST", `/findings/${finding.id}/answers`, { ...base, linkedIssue: "WT-30", extractionId: "x" })).status).toBe(400);
    expect((await call("GET", `/findings/${finding.id}`)).body).toMatchObject({ status: "open", answers: [] });
  });

  it("rejects a filed answer with an extraction of another watch or of a chat", async () => {
    const { client, call, review, author } = await withReview();
    const finding = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N1"))).body;
    for (const other of [await agentRun(client, "WT-999"), await agentRun(client, null)]) {
      const extraction = await client.extractions.record({ runId: other.id, title: "Retry the sync", body: "It stops.", team: "WT" });
      const input = { triage: "file", body: "Filed.", extractionId: extraction.id, authorRunId: author.id };
      const rejected = await call("POST", `/findings/${finding.id}/answers`, input);
      expect(rejected.status).toBe(400);
      expect(rejected.body.issues[0].path).toBe("extractionId");
    }
    expect((await call("GET", `/findings/${finding.id}`)).body).toMatchObject({ status: "open", answers: [] });
  });

  it("wakes the reviewer only when the last finding is answered", async () => {
    const { call, review, reviewer, author } = await withReview();
    const b1 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("B1"))).body;
    const n1 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N1"))).body;

    await call("POST", `/findings/${b1.id}/answers`, answerInput(author.id));
    await call("POST", `/findings/${b1.id}/answers`, answerInput(author.id));
    expect((await call("GET", "/wakeups?team=WT")).body).toEqual([]);

    await call("POST", `/findings/${n1.id}/answers`, answerInput(author.id));
    const wakeups = (await call("GET", "/wakeups?team=WT")).body;
    expect(wakeups).toEqual([
      expect.objectContaining({ reason: "review-answered", runId: reviewer.id, refId: review.id }),
    ]);

    await call("POST", `/findings/${n1.id}/answers`, answerInput(author.id));
    expect((await call("GET", "/wakeups?team=WT")).body).toHaveLength(1);
  });
});

describe("verdicts and close", () => {
  const sha = "a".repeat(40);
  const verdict = (v: "accepted" | "disputed", authorRunId: string) => ({ verdict: v, body: "Checked.", authorRunId });

  async function answered(label = "B1") {
    const ctx = await withReview();
    const finding = (await ctx.call("POST", `/reviews/${ctx.review.id}/findings`, findingInput(label))).body;
    await ctx.call("POST", `/findings/${finding.id}/answers`, answerInput(ctx.author.id));
    return { ...ctx, finding };
  }

  it("accepts an answered finding by the reviewer run", async () => {
    const { call, finding, reviewer } = await answered();
    const res = await call("POST", `/findings/${finding.id}/verdicts`, verdict("accepted", reviewer.id));
    expect(res.status).toBe(201);
    expect(res.body.status).toBe("accepted");
    expect(res.body.verdicts).toEqual([
      {
        id: expect.any(String),
        findingId: finding.id,
        verdict: "accepted",
        body: "Checked.",
        authorRunId: reviewer.id,
        createdAt: expect.any(String),
      },
    ]);
    expect((await call("GET", `/findings/${finding.id}`)).body).toEqual(res.body);
  });

  it("opens a disputed finding again, and a new answer makes it answered", async () => {
    const { call, finding, reviewer, author, review } = await answered();
    const disputed = await call("POST", `/findings/${finding.id}/verdicts`, verdict("disputed", reviewer.id));
    expect(disputed.body.status).toBe("open");
    const again = (await call("POST", `/findings/${finding.id}/answers`, answerInput(author.id))).body;
    expect(again.status).toBe("answered");
    expect(again.answers).toHaveLength(2);
    expect(again.verdicts.map((v: { verdict: string }) => v.verdict)).toEqual(["disputed"]);
    expect((await call("GET", `/reviews/${review.id}`)).body.findings[0]).toEqual(again);
  });

  it("returns 403 for a verdict by a run that is not the reviewer run of the round", async () => {
    const { call, finding, author } = await answered();
    expect((await call("POST", `/findings/${finding.id}/verdicts`, verdict("accepted", author.id))).status).toBe(403);
    expect((await call("GET", `/findings/${finding.id}`)).body).toMatchObject({ status: "answered", verdicts: [] });
  });

  it("returns 409 for a verdict on an open or an accepted finding", async () => {
    const { call, review, reviewer, finding } = await answered();
    const open = (await call("POST", `/reviews/${review.id}/findings`, findingInput("B2"))).body;
    expect((await call("POST", `/findings/${open.id}/verdicts`, verdict("accepted", reviewer.id))).status).toBe(409);
    await call("POST", `/findings/${finding.id}/verdicts`, verdict("accepted", reviewer.id));
    expect((await call("POST", `/findings/${finding.id}/verdicts`, verdict("disputed", reviewer.id))).status).toBe(409);
  });

  it("validates a verdict and a close", async () => {
    const { call, finding, reviewer, review } = await answered();
    expect((await call("POST", `/findings/${finding.id}/verdicts`, { ...verdict("accepted", reviewer.id), verdict: "maybe" })).status).toBe(400);
    expect((await call("POST", `/findings/${finding.id}/verdicts`, { ...verdict("accepted", reviewer.id), body: "" })).status).toBe(400);
    expect((await call("POST", "/findings/missing/verdicts", verdict("accepted", reviewer.id))).status).toBe(404);
    expect((await call("POST", `/findings/${finding.id}/verdicts`, verdict("accepted", "missing"))).status).toBe(404);
    expect((await call("POST", `/reviews/${review.id}/close`, { coversSha: "abc1234", authorRunId: reviewer.id })).status).toBe(400);
    expect((await call("POST", "/reviews/missing/close", { coversSha: sha, authorRunId: reviewer.id })).status).toBe(404);
  });

  it("closes the round when each blocking finding is accepted and each non-blocking finding has an answer", async () => {
    const { call, review, reviewer, author, finding } = await answered();
    const n1 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N1"))).body;
    const n2 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N2"))).body;
    await call("POST", `/findings/${n1.id}/answers`, answerInput(author.id));
    await call("POST", `/findings/${n2.id}/answers`, answerInput(author.id));
    await call("POST", `/findings/${n2.id}/verdicts`, verdict("accepted", reviewer.id));
    await call("POST", `/findings/${finding.id}/verdicts`, verdict("accepted", reviewer.id));

    const closed = await call("POST", `/reviews/${review.id}/close`, { coversSha: sha, authorRunId: reviewer.id });
    expect(closed.status).toBe(200);
    expect(closed.body).toMatchObject({ id: review.id, coversSha: sha });
    expect(closed.body.findings.map((f: { status: string }) => f.status)).toEqual(["accepted", "answered", "accepted"]);
    expect((await call("GET", `/reviews/${review.id}`)).body).toEqual(closed.body);
  });

  it("returns 409 that names the labels that do not meet the close rule", async () => {
    const { call, review, reviewer, author } = await answered("B1");
    const b2 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("B2"))).body;
    await call("POST", `/reviews/${review.id}/findings`, findingInput("N1"));
    const n2 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N2"))).body;
    await call("POST", `/findings/${n2.id}/answers`, answerInput(author.id));
    await call("POST", `/findings/${b2.id}/answers`, answerInput(author.id));
    await call("POST", `/findings/${b2.id}/verdicts`, verdict("accepted", reviewer.id));

    const res = await call("POST", `/reviews/${review.id}/close`, { coversSha: sha, authorRunId: reviewer.id });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("B1, N1.");
    expect(res.body.error).not.toMatch(/B2|N2/);
    expect((await call("GET", `/reviews/${review.id}`)).body.coversSha).toBeNull();
  });

  it("returns 403 for a close by another run", async () => {
    const { call, review, author } = await withReview();
    expect((await call("POST", `/reviews/${review.id}/close`, { coversSha: sha, authorRunId: author.id })).status).toBe(403);
    expect((await call("GET", `/reviews/${review.id}`)).body.coversSha).toBeNull();
  });

  // A round from before the check of the open has a reviewer run of another kind.
  it("returns 403 for a close by the reviewer run of an old round that is not a handoff run", async () => {
    const { call, db, review, reviewer } = await withReview();
    await db.update(runs).set({ kind: "review" }).where(eq(runs.id, reviewer.id));
    const res = await call("POST", `/reviews/${review.id}/close`, { coversSha: sha, authorRunId: reviewer.id });
    expect(res).toEqual({ status: 403, body: { error: "only a handoff run closes a review round" } });
    expect((await call("GET", `/reviews/${review.id}`)).body.coversSha).toBeNull();
  });

  it("replaces the head on a second close", async () => {
    const { call, review, reviewer } = await withReview();
    expect(review.coversSha).toBeNull();
    await call("POST", `/reviews/${review.id}/close`, { coversSha: sha, authorRunId: reviewer.id });
    const next = "b".repeat(40);
    const again = await call("POST", `/reviews/${review.id}/close`, { coversSha: next, authorRunId: reviewer.id });
    expect(again.body.coversSha).toBe(next);
  });

  it("sets the head back to null after a new answer or a verdict", async () => {
    const { call, review, reviewer, author, finding } = await answered("N1");
    const close = () => call("POST", `/reviews/${review.id}/close`, { coversSha: sha, authorRunId: reviewer.id });
    const covers = async () => (await call("GET", `/reviews/${review.id}`)).body.coversSha;

    expect((await close()).body.coversSha).toBe(sha);
    await call("POST", `/findings/${finding.id}/answers`, answerInput(author.id));
    expect(await covers()).toBeNull();

    await close();
    await call("POST", `/findings/${finding.id}/verdicts`, verdict("accepted", reviewer.id));
    expect(await covers()).toBeNull();
  });

  it("sets the head back to null after a new finding", async () => {
    const { call, review, reviewer } = await withReview();
    const close = () => call("POST", `/reviews/${review.id}/close`, { coversSha: sha, authorRunId: reviewer.id });
    expect((await close()).body.coversSha).toBe(sha);

    await call("POST", `/reviews/${review.id}/findings`, findingInput("B1"));
    expect((await call("GET", `/reviews/${review.id}`)).body.coversSha).toBeNull();
    const res = await close();
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("B1.");
  });

  it("does not wake the reviewer again on the answer after a dispute", async () => {
    const { call, finding, reviewer, author } = await answered();
    const ofReviewer = async () => (await call("GET", "/wakeups?team=WT")).body.filter((w: { runId: string }) => w.runId === reviewer.id);
    expect(await ofReviewer()).toHaveLength(1);
    await call("POST", `/findings/${finding.id}/verdicts`, verdict("disputed", reviewer.id));
    await call("POST", `/findings/${finding.id}/answers`, answerInput(author.id));
    expect(await ofReviewer()).toHaveLength(1);
  });

  // The verdict is on the last answer, so its author run gets the wakeup, and the wakeup names the finding.
  it("wakes the author run of the last answer on a dispute, and not on an accept", async () => {
    const { call, finding, reviewer, author, db, review } = await answered();
    const at = new Date().toISOString();
    const [second] = await db
      .insert(runs)
      .values({ id: randomUUID(), watchId: author.watchId, issue: author.issue, kind: "dev", status: "done", createdAt: at, updatedAt: at, statusAt: at })
      .returning({ id: runs.id });
    if (!second) throw new Error("no second author run");
    const disputes = async () => (await call("GET", "/wakeups?team=WT")).body.filter((w: { reason: string }) => w.reason === "review-disputed");
    await call("POST", `/findings/${finding.id}/verdicts`, verdict("disputed", reviewer.id));
    expect(await disputes()).toEqual([expect.objectContaining({ runId: author.id, refId: finding.id })]);

    await call("POST", `/findings/${finding.id}/answers`, answerInput(second.id));
    await call("POST", `/findings/${finding.id}/verdicts`, verdict("disputed", reviewer.id));
    const both = await disputes();
    expect(both).toHaveLength(2);
    expect(both[1]).toMatchObject({ runId: second.id, refId: finding.id });

    const n1 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N1"))).body;
    await call("POST", `/findings/${n1.id}/answers`, answerInput(author.id));
    await call("POST", `/findings/${n1.id}/verdicts`, verdict("accepted", reviewer.id));
    expect(await disputes()).toHaveLength(2);
  });

  // A handoff run is the author and the reviewer of its round. It answers and gives the verdict in its turn, so a
  // wakeup would only start a turn after the handoff ends.
  it("sends no answered and no dispute wakeup when the reviewer run is also the author run of the answer", async () => {
    const { call, review, reviewer } = await withReview();
    const finding = (await call("POST", `/reviews/${review.id}/findings`, findingInput("B1"))).body;
    await call("POST", `/findings/${finding.id}/answers`, answerInput(reviewer.id));
    await call("POST", `/findings/${finding.id}/verdicts`, verdict("disputed", reviewer.id));
    expect((await call("GET", "/wakeups?team=WT")).body).toEqual([]);
  });

  it("wakes the reviewer when another run answers the last finding after the reviewer answered one", async () => {
    const { call, review, reviewer, author } = await withReview();
    const b1 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("B1"))).body;
    const n1 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N1"))).body;
    await call("POST", `/findings/${b1.id}/answers`, answerInput(reviewer.id));
    await call("POST", `/findings/${n1.id}/answers`, answerInput(author.id));
    expect((await call("GET", "/wakeups?team=WT")).body).toEqual([
      expect.objectContaining({ reason: "review-answered", runId: reviewer.id, refId: review.id }),
    ]);
  });

  // The reviewer run wrote the last answer, but not every answer: it has not seen the answer of the other run.
  it("wakes the reviewer when the reviewer run answers the last finding after another run answered one", async () => {
    const { call, review, reviewer, author } = await withReview();
    const b1 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("B1"))).body;
    const n1 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N1"))).body;
    await call("POST", `/findings/${b1.id}/answers`, answerInput(author.id));
    await call("POST", `/findings/${n1.id}/answers`, answerInput(reviewer.id));
    expect((await call("GET", "/wakeups?team=WT")).body).toEqual([
      expect.objectContaining({ reason: "review-answered", runId: reviewer.id, refId: review.id }),
    ]);
  });

  // The answers of the other run woke the reviewer already. The new finding and its answer are of the reviewer run,
  // so that run has them: a second wakeup has nothing new, and it blocks Mark done until the runner acks it.
  it("does not wake the reviewer again when the reviewer run answers its own new finding after another run's answers woke it", async () => {
    const { call, review, reviewer, author } = await withReview();
    const answered = async () => (await call("GET", "/wakeups?team=WT")).body.filter((w: { reason: string }) => w.reason === "review-answered");
    const b1 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("B1"))).body;
    await call("POST", `/findings/${b1.id}/answers`, answerInput(author.id));
    expect(await answered()).toHaveLength(1);

    const n2 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N2"))).body;
    await call("POST", `/findings/${n2.id}/answers`, answerInput(reviewer.id));
    expect(await answered()).toHaveLength(1);
  });

  it("wakes the reviewer again when another run answers a new finding after the first wakeup", async () => {
    const { call, review, reviewer, author } = await withReview();
    const answered = async () => (await call("GET", "/wakeups?team=WT")).body.filter((w: { reason: string }) => w.reason === "review-answered");
    const b1 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("B1"))).body;
    await call("POST", `/findings/${b1.id}/answers`, answerInput(author.id));
    expect(await answered()).toHaveLength(1);

    const n2 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N2"))).body;
    await call("POST", `/findings/${n2.id}/answers`, answerInput(author.id));
    expect(await answered()).toEqual([
      expect.objectContaining({ runId: reviewer.id, refId: review.id }),
      expect.objectContaining({ runId: reviewer.id, refId: review.id }),
    ]);
  });

  // The answer of the second wakeup has the same millisecond as the first wakeup. Its seq is higher, so it counts.
  it("wakes the reviewer again on an answer in the same millisecond as the first wakeup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-07T10:00:00.000Z"));
    const { call, review, author, db } = await withReview();
    const b1 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("B1"))).body;
    await call("POST", `/findings/${b1.id}/answers`, answerInput(author.id));
    const n2 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N2"))).body;
    await call("POST", `/findings/${n2.id}/answers`, answerInput(author.id));

    const sent = await db
      .select({ createdAt: wakeups.createdAt, answerSeq: wakeups.answerSeq })
      .from(wakeups)
      .orderBy(asc(wakeups.seq));
    expect(sent).toHaveLength(2);
    expect(sent[1]!.createdAt).toBe(sent[0]!.createdAt);
    expect(sent[1]!.answerSeq).toBeGreaterThan(sent[0]!.answerSeq!);
  });

  it("keeps the highest answer seq of the review on a review-answered wakeup, and null on the other wakeups", async () => {
    const { call, review, reviewer, author, db } = await withReview();
    const b1 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("B1"))).body;
    const n1 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N1"))).body;
    await call("POST", `/findings/${b1.id}/answers`, answerInput(author.id));
    await call("POST", `/findings/${b1.id}/answers`, answerInput(author.id));
    await call("POST", `/findings/${n1.id}/answers`, answerInput(author.id));
    await call("POST", `/findings/${b1.id}/verdicts`, verdict("disputed", reviewer.id));

    const [highest] = await db.select({ seq: max(findingAnswers.seq) }).from(findingAnswers);
    expect(await db.select({ reason: wakeups.reason, answerSeq: wakeups.answerSeq }).from(wakeups).orderBy(asc(wakeups.seq))).toEqual([
      { reason: "review-answered", answerSeq: highest!.seq },
      { reason: "review-disputed", answerSeq: null },
    ]);
  });
});
