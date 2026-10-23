import { ApiRequestError } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { createToolset } from "../src/tools.ts";
import { fakeClient } from "./fakes.ts";

function setup() {
  const { fake, client } = fakeClient();
  const toolset = createToolset({ client, sessionId: "s1", issue: "WT-12" });
  const call = (name: string, args: Record<string, unknown>) =>
    toolset.tools.find((t) => t.name === name)!.handler(args, {});
  return { fake, toolset, call };
}

const ask = {
  question: "SQLite or Postgres?",
  options: [
    { key: "a", label: "SQLite" },
    { key: "b", label: "Postgres" },
  ],
  recommendation: "a",
  context: "The store is small.",
};

describe("watchtower tools", () => {
  it("does not expose the fields the runner supplies", () => {
    const { toolset } = setup();
    const shape = (name: string) => Object.keys(toolset.tools.find((t) => t.name === name)!.inputSchema);
    expect(shape("ask_question")).not.toContain("sessionId");
    expect(shape("ask_question")).not.toContain("issue");
    expect(shape("open_review")).not.toContain("reviewerSessionId");
    expect(shape("answer_finding")).not.toContain("authorSessionId");
  });

  it("ask_question uses the runner's session ID and issue, not the model's", async () => {
    const { fake, toolset, call } = setup();
    const res = await call("ask_question", { ...ask, sessionId: "evil", issue: "XX-1" });
    expect(res.isError).toBeUndefined();
    expect(fake.questions.create).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s1", issue: "WT-12", question: ask.question }),
    );
    expect(toolset.asked()).toBe(true);
  });

  it("open_review and answer_finding use the runner's session ID", async () => {
    const { fake, call } = setup();
    await call("open_review", {
      repo: "buzdyk/watchtower",
      pr: 7,
      headSha: "abc1234",
      reviewerSessionId: "evil",
    });
    expect(fake.reviews.create).toHaveBeenCalledWith(
      expect.objectContaining({ reviewerSessionId: "s1" }),
    );
    await call("answer_finding", {
      findingId: "f1",
      triage: "answer",
      body: "Intended.",
      authorSessionId: "evil",
    });
    expect(fake.findings.answer).toHaveBeenCalledWith(
      "f1",
      expect.objectContaining({ authorSessionId: "s1", triage: "answer" }),
    );
  });

  it("post_finding and get_review pass the review ID", async () => {
    const { fake, call } = setup();
    await call("post_finding", {
      reviewId: "r1",
      label: "B1",
      severity: "blocking",
      path: "src/a.ts",
      line: 3,
      scenario: "Null input crashes.",
      fix: "Guard it.",
    });
    expect(fake.reviews.addFinding).toHaveBeenCalledWith(
      "r1",
      expect.objectContaining({ label: "B1", side: "RIGHT" }),
    );
    const res = await call("get_review", { reviewId: "r1" });
    expect(fake.reviews.get).toHaveBeenCalledWith("r1");
    expect(JSON.parse(res.content[0]!.type === "text" ? res.content[0]!.text : "")).toMatchObject({
      id: "r1",
    });
  });

  it("returns API errors as tool errors", async () => {
    const { fake, toolset, call } = setup();
    fake.questions.create.mockRejectedValueOnce(
      new ApiRequestError(409, { error: "session is not running" }),
    );
    const res = await call("ask_question", ask);
    expect(res.isError).toBe(true);
    expect(res.content[0]).toMatchObject({ text: expect.stringContaining("session is not running") });
    expect(toolset.asked()).toBe(false);
  });

  it("returns contract refinement errors as tool errors without an API call", async () => {
    const { fake, call } = setup();
    const res = await call("ask_question", { ...ask, recommendation: "z" });
    expect(res.isError).toBe(true);
    expect(fake.questions.create).not.toHaveBeenCalled();
  });
});
