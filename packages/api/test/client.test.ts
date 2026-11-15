import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@watchtower/contract";
import { agentRun, asHandoff, setup } from "./helpers.ts";

// Drives the API through the contract client, so every body is parsed with the contract schemas.
describe("contract client", () => {
  it("runs a question and a review round end to end", async () => {
    const { client, db } = await setup();

    const run = await asHandoff(db, await agentRun(client, "WT-16"));
    await client.runs.heartbeat(run.id);

    const question = await client.questions.create({
      runId: run.id,
      question: "Which store?",
      options: [
        { key: "sqlite", label: "SQLite" },
        { key: "pg", label: "Postgres" },
      ],
      recommendation: "sqlite",
    });
    expect((await client.runs.get(run.id)).status).toBe("running");
    // The runner sets the run waiting after the turn.
    await client.runs.update(run.id, { status: "waiting" });
    await client.questions.answer(question.id, { optionKey: "sqlite" });
    expect(await client.questions.list({ status: "answered", issue: "WT-16" })).toHaveLength(1);
    expect((await client.questions.get(question.id)).answer?.optionKey).toBe("sqlite");
    const adr = "https://github.com/buzdyk/watchtower/pull/12";
    expect(await client.questions.update(question.id, { adr })).toMatchObject({ id: question.id, adr, status: "answered" });
    expect((await client.questions.update(question.id, { adr: null })).adr).toBeNull();
    const invalid = await client.questions.update(question.id, { adr: "0005" }).catch((e) => e);
    expect(invalid).toBeInstanceOf(ApiRequestError);
    expect(invalid.status).toBe(400);

    const review = await client.reviews.create({
      repo: "buzdyk/rental-ledger",
      pr: 12,
      headSha: "0123abc",
      reviewerRunId: run.id,
    });
    const finding = await client.reviews.addFinding(review.id, {
      label: "B1",
      severity: "blocking",
      path: "src/app.ts",
      line: 3,
      endLine: 5,
      side: "LEFT",
      scenario: "A missing token passes.",
      fix: "Check the token.",
      pinningTest: "test/auth.test.ts",
    });
    await client.findings.answer(finding.id, {
      triage: "file",
      body: "Out of scope.",
      linkedIssue: "WT-30",
      authorRunId: run.id,
    });
    expect((await client.findings.get(finding.id)).status).toBe("answered");
    expect(await client.reviews.list({ repo: "buzdyk/rental-ledger", pr: 12 })).toHaveLength(1);
    expect((await client.reviews.get(review.id)).findings[0]?.answers).toHaveLength(1);
    const accepted = await client.findings.verdict(finding.id, { verdict: "accepted", body: "Filed.", authorRunId: run.id });
    expect(accepted.status).toBe("accepted");
    expect(accepted.verdicts.map((v) => v.verdict)).toEqual(["accepted"]);
    const coversSha = "f".repeat(40);
    const closed = await client.reviews.close(review.id, { coversSha, authorRunId: run.id });
    expect(closed).toMatchObject({ id: review.id, coversSha });
    expect(closed.findings.map((f) => f.status)).toEqual(["accepted"]);
    expect((await client.reviews.get(review.id)).coversSha).toBe(coversSha);

    const wakeups = await client.wakeups.pending({ team: "WT" });
    // The run answers its own round, so the answer wakes no run.
    expect(wakeups.map((w) => w.reason)).toEqual(["question-answered"]);
    for (const w of wakeups) await client.wakeups.ack(w.id);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("surfaces API errors in the ApiError shape", async () => {
    const { client } = await setup();
    const error = await client.runs.get("missing").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiRequestError);
    expect(error).toMatchObject({ status: 404, body: { error: "run not found" } });
  });
});
