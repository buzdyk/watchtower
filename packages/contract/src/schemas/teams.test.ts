import { describe, expect, it } from "vitest";
import { isClosed, IssueCursor, IssueStatusSpan, SyncIssues, UpsertIssue } from "./teams.ts";

describe("isClosed", () => {
  it("is true for a closed status or a closedAt, and false for an open status with no closedAt", () => {
    expect(isClosed({ status: "Done", closedAt: null })).toBe(true);
    expect(isClosed({ status: "Canceled", closedAt: null })).toBe(true);
    expect(isClosed({ status: "Duplicate", closedAt: null })).toBe(true);
    expect(isClosed({ status: "Scoping", closedAt: "2026-10-02T00:00:00.000Z" })).toBe(true);
    expect(isClosed({ status: "Released", closedAt: "2026-10-20T10:00:00.000Z" })).toBe(true);
    expect(isClosed({ status: "In Progress", closedAt: null })).toBe(false);
  });
});

describe("the status spans of an issue", () => {
  const issue = {
    key: "WT-1",
    team: "WT",
    title: "t",
    status: "In Progress",
    parent: null,
    labels: [],
    description: "",
    prs: [],
    closedAt: null,
    updatedAt: "2026-10-20T10:00:00.000Z",
    createdAt: "2026-10-19T10:00:00.000Z",
  };

  it("parses a span, with a null endedAt for the current status", () => {
    const span = { status: "Todo", startedAt: "2026-10-19T10:00:00.000Z", endedAt: null };
    expect(IssueStatusSpan.parse(span)).toEqual(span);
    expect(IssueStatusSpan.safeParse({ ...span, endedAt: "not a time" }).success).toBe(false);
    expect(IssueStatusSpan.safeParse({ status: "Todo", endedAt: null }).success).toBe(false);
  });

  it("parses a span with a null status, and rejects an empty status", () => {
    const span = { status: null, startedAt: "2026-10-19T10:00:00.000Z", endedAt: null };
    expect(IssueStatusSpan.parse(span)).toEqual(span);
    expect(IssueStatusSpan.safeParse({ ...span, status: "" }).success).toBe(false);
  });

  it("keeps statusSpans of an upsert absent when it is absent, and parses the spans when they are given", () => {
    expect(UpsertIssue.parse(issue).statusSpans).toBeUndefined();
    const statusSpans = [
      { status: "Todo", startedAt: "2026-10-19T10:00:00.000Z", endedAt: "2026-10-20T10:00:00.000Z" },
      { status: "In Progress", startedAt: "2026-10-20T10:00:00.000Z", endedAt: null },
    ];
    expect(UpsertIssue.parse({ ...issue, statusSpans }).statusSpans).toEqual(statusSpans);
    expect(UpsertIssue.safeParse({ ...issue, statusSpans: [{ status: "Todo" }] }).success).toBe(false);
  });

  it("needs noSpans in the cursor, as issue keys", () => {
    const cursor = { at: null, keys: [], noSpans: ["WT-1", "AB2-3"] };
    expect(IssueCursor.parse(cursor)).toEqual({ ...cursor, project: null, rescoping: false, linearTeam: null });
    expect(IssueCursor.safeParse({ at: null, keys: [] }).success).toBe(false);
    expect(IssueCursor.safeParse({ ...cursor, noSpans: ["wt-1"] }).success).toBe(false);
  });

  // The project of the last sync with no error. An api from before it gives none: the whole team.
  it("gives the cursor the project of the last sync, null with none", () => {
    const cursor = { at: null, keys: [], noSpans: [] };
    expect(IssueCursor.parse({ ...cursor, project: "p1" }).project).toBe("p1");
    expect(IssueCursor.parse(cursor).project).toBeNull();
    expect(SyncIssues.parse({})).toEqual({ linearTeam: null, project: null });
    expect(SyncIssues.parse({ project: "p1" })).toEqual({ linearTeam: null, project: "p1" });
    for (const bad of [{ project: "" }, { project: 1 }, { project: "p1", team: "WT" }]) expect(SyncIssues.safeParse(bad).success).toBe(false);
  });

  // The Linear team of the last sync with no error (WT-1076). An api or a runner from before it gives none.
  it("gives the cursor and the sync the Linear team, null with none", () => {
    const cursor = { at: null, keys: [], noSpans: [] };
    expect(IssueCursor.parse(cursor).linearTeam).toBeNull();
    expect(IssueCursor.parse({ ...cursor, linearTeam: "DEV" }).linearTeam).toBe("DEV");
    expect(SyncIssues.parse({ linearTeam: "DEV", project: null })).toEqual({ linearTeam: "DEV", project: null });
    for (const bad of [{ linearTeam: "" }, { linearTeam: "dev" }, { linearTeam: 1 }]) expect(SyncIssues.safeParse(bad).success).toBe(false);
  });

  // An api from before the mark of a sync of a new scope gives none: no such sync.
  it("gives the cursor the mark of a sync of a new scope, false with none", () => {
    const cursor = { at: null, keys: [], noSpans: [] };
    expect(IssueCursor.parse(cursor).rescoping).toBe(false);
    expect(IssueCursor.parse({ ...cursor, rescoping: true }).rescoping).toBe(true);
    expect(IssueCursor.safeParse({ ...cursor, rescoping: "yes" }).success).toBe(false);
  });
});
