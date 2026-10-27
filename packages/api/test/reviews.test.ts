import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { runs } from "../src/db/schema.ts";
import { agentRun, answerInput, findingInput, reviewInput, setup } from "./helpers.ts";

// The author opened the PR in its run and ended. The reviewer is a run of kind review in the same watch.
// No route starts a review run yet, so the test writes it to the store.
async function withReview() {
  const ctx = await setup();
  const author = await ctx.client.runs.update((await agentRun(ctx.client)).id, { status: "done" });
  await ctx.client.watches.setPr(author.watchId, { prUrl: "https://github.com/buzdyk/rental-ledger/pull/7" });
  const at = new Date().toISOString();
  const [reviewer] = await ctx.db
    .insert(runs)
    .values({ id: randomUUID(), watchId: author.watchId, issue: author.issue, kind: "review", status: "running", createdAt: at, updatedAt: at })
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

  it("wakes the reviewer only when the last finding is answered", async () => {
    const { call, review, reviewer, author } = await withReview();
    const b1 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("B1"))).body;
    const n1 = (await call("POST", `/reviews/${review.id}/findings`, findingInput("N1"))).body;

    await call("POST", `/findings/${b1.id}/answers`, answerInput(author.id));
    await call("POST", `/findings/${b1.id}/answers`, answerInput(author.id));
    expect((await call("GET", "/wakeups")).body).toEqual([]);

    await call("POST", `/findings/${n1.id}/answers`, answerInput(author.id));
    const wakeups = (await call("GET", "/wakeups")).body;
    expect(wakeups).toEqual([
      expect.objectContaining({ reason: "review-answered", runId: reviewer.id, refId: review.id }),
    ]);

    await call("POST", `/findings/${n1.id}/answers`, answerInput(author.id));
    expect((await call("GET", "/wakeups")).body).toHaveLength(1);
  });
});
