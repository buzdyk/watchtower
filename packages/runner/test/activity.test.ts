import { describe, expect, it } from "vitest";
import { answerComment } from "../src/activity.ts";
import { question } from "./fakes.ts";

const answered = (answeredBy: string, via: "overseer" | null) =>
  question({ status: "answered", answer: { optionKey: "a", text: null, answeredBy, answeredAt: "2026-11-14T10:00:00.000Z", via } });

describe("answerComment", () => {
  it("names the user, and the overseer when it sent the answer on behalf of the user (ADR 0040)", () => {
    expect(answerComment(answered("user", null)).split("\n").at(-1)).toBe("By user.");
    expect(answerComment(answered("user", "overseer")).split("\n").at(-1)).toBe("By user, via the overseer.");
    expect(answerComment(answered("overseer", "overseer")).split("\n").at(-1)).toBe("By overseer.");
  });
});
