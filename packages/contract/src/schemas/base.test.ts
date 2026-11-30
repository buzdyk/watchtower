import { describe, expect, it } from "vitest";
import { IssueKey, Team, Timestamp, Via } from "./base.ts";
import { Actor } from "./watches.ts";
import { ExtractionDecider } from "./extractions.ts";
import { FeedQuery } from "./feed.ts";

describe("Timestamp", () => {
  it("refuses the year 0000, which Postgres does not store, and takes the years 0001 to 9999", () => {
    const zero = Timestamp.safeParse("0000-01-01T00:00:00Z");
    expect(zero.success).toBe(false);
    expect(zero.error?.issues[0]?.message).toBe("a year from 0001 to 9999");
    expect(Timestamp.nullable().safeParse("0000-12-31T23:59:59.999Z").success).toBe(false);
    for (const at of ["0001-01-01T00:00:00Z", "2026-10-29T06:00:00.000Z", "9999-12-31T23:59:59.999Z"]) {
      expect(Timestamp.safeParse(at).success).toBe(true);
    }
  });
});

describe("Team and IssueKey", () => {
  it("take a team key with a digit after its first letter, as Linear gives", () => {
    for (const team of ["WT", "AB2", "A1B"]) expect(Team.safeParse(team).success).toBe(true);
    for (const team of ["", "wt", "2B", "W-T", "W T"]) expect(Team.safeParse(team).success).toBe(false);
    for (const key of ["WT-12", "AB2-3"]) expect(IssueKey.safeParse(key).success).toBe(true);
    for (const key of ["2B-3", "ab2-3", "AB2", "AB2-", "AB2-x"]) expect(IssueKey.safeParse(key).success).toBe(false);
  });
});

describe("the writer of the overseer (ADR 0040)", () => {
  it("takes the actor overseer, in the feed query too, and the decider overseer", () => {
    expect(Actor.parse("overseer")).toBe("overseer");
    expect(FeedQuery.parse({ actor: "overseer" }).actor).toBe("overseer");
    expect(ExtractionDecider.parse("overseer")).toBe("overseer");
  });

  it("takes only the via overseer or null", () => {
    expect(Via.parse("overseer")).toBe("overseer");
    expect(Via.parse(null)).toBeNull();
    expect(Via.safeParse("user").success).toBe(false);
  });
});
