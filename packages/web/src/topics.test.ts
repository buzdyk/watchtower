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

  // GET /issues/titles reads only the key and the title of the issues, not the blockers.
  it("gives only issues for the issue titles", () => {
    expect(READS.issueTitles).toEqual(["issues"]);
  });

  // Each read of an ask joins the watch for its issue and the synced issues for the title (selectAsks).
  it("gives watches and issues for the asks", () => {
    expect(READS.asks).toEqual(["asks", "watches", "issues"]);
  });

  // GET /watches/:id gives each run with its stack. GET /stacks reads the snapshot, not run_stacks. GET /done
  // does not read run_stacks, so a stack report does not load the done list again.
  it("gives run_stacks for the watch view, not for the stacks or the done list", () => {
    expect(READS.watch).toContain("run_stacks");
    expect(READS.stacks).not.toContain("run_stacks");
    expect(READS.done).not.toContain("run_stacks");
  });

  // GET /stacks reads the snapshot and joins each stack to its run and the watch of the run (ADR 0031 of the stack
  // snapshot).
  it("gives the snapshot, the runs and the watches for the stacks", () => {
    expect(READS.stacks).toEqual(expect.arrayContaining(["stacks_report", "runs", "watches"]));
  });

  // GET /done reads the tag of a release and the message count of a watch. The publish of a release writes only
  // releases, after the watch is done.
  it("gives releases and messages for the done list", () => {
    expect(READS.done).toContain("releases");
    expect(READS.done).toContain("messages");
  });

  // The feed sets waiting from the status of a question, the stop of its run and the done of its watch, so an
  // answer, a stop or a done loads the Events page again and its badge follows.
  it("gives questions, runs and watches for the feed", () => {
    expect(READS.feed).toEqual(expect.arrayContaining(["questions", "runs", "watches"]));
  });
});
