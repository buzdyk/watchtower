import { describe, expect, it } from "vitest";
import { answerInput, findingInput, reviewInput, sessionInput, setup } from "./helpers.ts";

async function withReview() {
  const ctx = setup();
  const reviewer = (await ctx.call("POST", "/sessions", { ...sessionInput, kind: "review" })).body;
  const author = (await ctx.call("POST", "/sessions", sessionInput)).body;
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

  it("returns 404 for an unknown reviewer session or review", async () => {
    const { call } = setup();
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
      authorSessionId: author.id,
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
        authorSessionId: author.id,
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
    const fixWithoutCommit = { triage: "fix", body: "Fixed.", authorSessionId: author.id };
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
      expect.objectContaining({ reason: "review-answered", sessionId: reviewer.id, refId: review.id }),
    ]);

    await call("POST", `/findings/${n1.id}/answers`, answerInput(author.id));
    expect((await call("GET", "/wakeups")).body).toHaveLength(1);
  });
});
