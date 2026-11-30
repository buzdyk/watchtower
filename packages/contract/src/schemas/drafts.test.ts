import { describe, expect, it } from "vitest";
import { OpenDraft, SaveDraftDoc, SaveDraftDocRequest } from "./drafts.ts";

describe("SaveDraftDoc", () => {
  const doc = { ref: "WT-12", action: "update", title: "Store the runs", markdown: "## What" };

  it("fills the defaults", () => {
    expect(SaveDraftDoc.parse({ ref: "WT-12", action: "cancel", title: "Old" })).toEqual({
      ref: "WT-12",
      action: "cancel",
      title: "Old",
      markdown: "",
      blockedBy: [],
    });
  });

  it.each([
    ["update", "WT-12", true],
    ["cancel", "WT-12", true],
    ["create", "new-retry-the-sync", true],
    ["create", "WT-12", false],
    ["update", "new-retry", false],
    // The API refuses it when the doc has no linearKey.
    ["cancel", "new-retry", true],
  ])("%s with the ref %s: %s", (action, ref, ok) => {
    expect(SaveDraftDoc.safeParse({ ...doc, action, ref }).success).toBe(ok);
  });

  it("rejects a duplicate blocker", () => {
    expect(SaveDraftDoc.safeParse({ ...doc, blockedBy: ["WT-1", "WT-1"] }).success).toBe(false);
  });

  // The body of PUT /drafts/:root/docs/:ref has the same checks.
  it.each([
    ["an update", { ref: "WT-2", action: "update" }, true],
    ["a create with an issue key", { ref: "WT-2", action: "create" }, false],
    ["an update with a new- ref", { ref: "new-a", action: "update" }, false],
    ["a duplicate blocker", { ref: "WT-2", action: "update", blockedBy: ["WT-3", "WT-3"] }, false],
  ])("SaveDraftDocRequest: %s is %s", (_, over, ok) => {
    expect(SaveDraftDocRequest.safeParse({ ...doc, runId: "run1", turn: "t1", ...over }).success).toBe(ok);
  });

  it.each(["new-", "new-Retry", "retry", "new-a_b"])("rejects the ref %s", (ref) => {
    expect(SaveDraftDoc.safeParse({ ...doc, action: "create", ref }).success).toBe(false);
  });
});

describe("OpenDraft", () => {
  const member = { key: "WT-12", updatedAt: "2026-10-20T10:00:00.000Z" };

  it("rejects no members and duplicate members", () => {
    expect(OpenDraft.safeParse({ runId: "run1", members: [] }).success).toBe(false);
    expect(OpenDraft.safeParse({ runId: "run1", members: [member, member] }).success).toBe(false);
  });
});
