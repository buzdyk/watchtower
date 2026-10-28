import { describe, expect, it } from "vitest";
import { READS } from "./topics.ts";

describe("READS", () => {
  // GET /watches/:id/extractions reads the pending filings from wakeups (pendingFiles).
  it("gives wakeups for the extractions of a watch", () => {
    expect(READS.extractions).toContain("wakeups");
  });

  // The watch view reads the facts of a pick from GET /issues, which reads issue_blockers (blockersOf).
  it("gives issue_blockers for the watch view", () => {
    expect(READS.watch).toContain("issue_blockers");
  });
});
