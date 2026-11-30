import { describe, expect, it } from "vitest";
import { READS } from "./topics.ts";

describe("READS", () => {
  // GET /reviews gives each round with its findings, their answers and verdicts, and the status and the Linear issue of
  // the extraction of a filed finding.
  it("gives the findings, their threads and the extractions for the reviews", () => {
    expect(READS.reviews).toEqual(["reviews", "findings", "finding_answers", "finding_verdicts", "extractions"]);
  });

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

  // Each read of an ask joins the watch for its issue, the synced issues for the title and the chat that Chat started
  // about the ask (selectAsks).
  it("gives watches, issues and chats for the asks", () => {
    expect(READS.asks).toEqual(["asks", "watches", "issues", "chats"]);
  });

  // Each read of an extraction gives the chat that Chat started about it (startedChats), so Chat shows "Open chat".
  it("gives chats for the extractions", () => {
    expect(READS.extractions).toContain("chats");
    expect(READS.allExtractions).toContain("chats");
  });

  // GET /chats and GET /chats/:id give the counts of the extractions of each chat.
  it("gives extractions for the chats and the chat", () => {
    expect(READS.chats).toContain("extractions");
    expect(READS.chat).toContain("extractions");
  });

  // GET /watches/:id gives each run with its stack. GET /stacks reads the snapshot, not run_stacks. GET /done
  // does not read run_stacks, so a stack report does not load the done list again.
  it("gives run_stacks for the watch view, not for the stacks or the done list", () => {
    expect(READS.watch).toContain("run_stacks");
    expect(READS.stacks).not.toContain("run_stacks");
    expect(READS.done).not.toContain("run_stacks");
  });

  // Each read of a run gives Run.usage, the sums of the run_usage rows of the run. GET /watches/:id also gives the
  // sums of all the runs of the watch. GET /done and GET /stacks give no usage.
  it("gives run_usage for each read of a run, not for the stacks or the done list", () => {
    for (const read of [READS.runs, READS.watch, READS.chat, READS.ops, READS.inProgress]) expect(read).toContain("run_usage");
    expect(READS.stacks).not.toContain("run_usage");
    expect(READS.done).not.toContain("run_usage");
  });

  // GET /stacks reads the snapshot and joins each stack to its run and the watch of the run (ADR 0032).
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

  // GET /questions sets waits from the status of a question, the stop of its run and the done of its watch, so a stop
  // or a done loads the open questions again and the nav count follows.
  it("gives questions, runs and watches for the questions", () => {
    expect(READS.questions).toEqual(expect.arrayContaining(["questions", "runs", "watches"]));
  });

  // GET /releases joins each release to its run for the summary, so the end of a release run loads the list again.
  // WT-1154: the issue of the extraction of each failed test file of a release.
  it("gives releases, runs and extractions for the releases", () => {
    expect(READS.releases).toEqual(["releases", "runs", "extractions"]);
  });

  // GET /watches/:id/path reads the watch, the spansReadAt of its issue and the status spans, the PR log, the runs and
  // their turns.
  it("gives the tables of the Path of a watch", () => {
    expect(READS.path).toEqual(["watches", "issues", "issue_status_spans", "watch_prs", "runs", "run_turns"]);
  });
});
