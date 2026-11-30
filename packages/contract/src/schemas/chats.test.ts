import { describe, expect, it } from "vitest";
import { WakeupReason } from "./wakeups.ts";
import {
  ChatListQuery,
  CreateChat,
  drainedError,
  drainedNote,
  DrainStop,
  InterruptRun,
  isUnfiledBlock,
  unfiledBlock,
  UpdateRun,
} from "./chats.ts";

describe("CreateChat", () => {
  it("needs a prompt, takes a team, and gives the start to the user without startedBy", () => {
    expect(CreateChat.parse({ prompt: " Look into the logs " })).toEqual({ prompt: "Look into the logs", startedBy: "user" });
    expect(CreateChat.parse({ prompt: "Look", team: "NS", startedBy: "agent" })).toEqual({ prompt: "Look", team: "NS", startedBy: "agent" });
    expect(CreateChat.safeParse({ prompt: "  " }).success).toBe(false);
    expect(CreateChat.safeParse({}).success).toBe(false);
  });
});

describe("ChatListQuery", () => {
  it("gives the open chats by default, and the closed ones with closed=true", () => {
    expect(ChatListQuery.parse({})).toEqual({ closed: false });
    expect(ChatListQuery.parse({ closed: "false" })).toEqual({ closed: false });
    expect(ChatListQuery.parse({ closed: "true" })).toEqual({ closed: true });
    expect(ChatListQuery.safeParse({ closed: "yes" }).success).toBe(false);
  });
});

describe("unfiledBlock", () => {
  it("is the text that isUnfiledBlock matches, and isUnfiledBlock matches no other block of Mark done", () => {
    expect(unfiledBlock(1)).toBe("the watch has 1 unfiled extraction");
    expect(unfiledBlock(2)).toBe("the watch has 2 unfiled extractions");
    expect(isUnfiledBlock(unfiledBlock(1))).toBe(true);
    expect(isUnfiledBlock(unfiledBlock(2))).toBe(true);
    for (const blocked of [
      "the watch has a queued, running, waiting or interrupted run",
      "a run of the watch has an open question",
      "a review of the watch has an open finding",
      "a message waits for the agent",
      "an answer waits for its run",
    ]) {
      expect(isUnfiledBlock(blocked)).toBe(false);
    }
  });
});

describe("drain stop", () => {
  it("DrainStop takes a note that is not blank, and trims it", () => {
    expect(DrainStop.parse({ note: "  Step 3: the fixes are committed.  " })).toEqual({ note: "Step 3: the fixes are committed." });
    expect(DrainStop.safeParse({ note: "  " }).success).toBe(false);
    expect(DrainStop.safeParse({}).success).toBe(false);
  });

  it("WakeupReason has drained", () => {
    expect(WakeupReason.parse("drained")).toBe("drained");
  });

  it("InterruptRun takes drained, and not with resumeAt", () => {
    expect(InterruptRun.parse({ reason: "r", drained: true })).toEqual({ reason: "r", drained: true });
    expect(InterruptRun.safeParse({ reason: "r", drained: false }).success).toBe(false);
    expect(InterruptRun.safeParse({ reason: "r", drained: true, resumeAt: "2026-10-28T15:00:00.000Z" }).success).toBe(false);
  });

  it("putBack goes with a change to waiting, done or failed, and with an interrupt that has no resumeAt and is not drained", () => {
    for (const status of ["waiting", "done", "failed"] as const) expect(UpdateRun.safeParse({ status, putBack: true }).success, status).toBe(true);
    for (const input of [{ putBack: true }, { status: "running", putBack: true }, { status: "queued", putBack: true }]) {
      expect(UpdateRun.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
    expect(InterruptRun.parse({ reason: "r", putBack: true })).toEqual({ reason: "r", putBack: true });
    expect(InterruptRun.safeParse({ reason: "r", putBack: true, drained: true }).success).toBe(false);
    expect(InterruptRun.safeParse({ reason: "r", putBack: true, resumeAt: "2026-10-28T15:00:00.000Z" }).success).toBe(false);
  });

  it("drainedNote gives back the note of drainedError, and null for an error with no prefix", () => {
    expect(drainedNote(drainedError(" Next: re-grill. "))).toBe("Next: re-grill.");
    expect(drainedNote("Other error.")).toBeNull();
    expect(drainedNote(null)).toBeNull();
  });
});
