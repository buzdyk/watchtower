import { describe, expect, it } from "vitest";
import { CreateReplyRound } from "./reply-rounds.ts";

describe("CreateReplyRound", () => {
  const reply = (label: string, more: Record<string, unknown> = {}) => ({
    threadId: `PRRT_${label}`,
    pr: 7,
    path: "src/a.ts",
    label,
    triage: "fix",
    body: `Fixed ${label}.`,
    ...more,
  });
  const round = (replies: unknown[] = [reply("B1"), reply("N1")]) => ({
    repo: "buzdyk/rental-ledger",
    pr: 7,
    headSha: "abc1234abc1234abc1234abc1234abc1234abc12",
    pushSha: "def5678def5678def5678def5678def5678def56",
    replies,
  });

  it("takes a round", () => {
    expect(CreateReplyRound.safeParse(round()).success).toBe(true);
  });

  it.each([
    ["two replies to one thread", round([reply("B1"), reply("B2", { threadId: "PRRT_B1" })])],
    ["a thread that is not a review thread", round([reply("B1", { threadId: "T_B1" })])],
    ["an empty path", round([reply("B1", { path: "" })])],
    ["an empty label", round([reply("B1", { label: "" })])],
    ["a blank body that does not resolve", round([reply("B1", { body: "   " })])],
    ["a short pushSha", { ...round(), pushSha: "def5678" }],
  ])("rejects a round with %s", (_, input) => {
    expect(CreateReplyRound.safeParse(input).success).toBe(false);
  });
});
