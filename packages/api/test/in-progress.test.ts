import { describe, expect, it } from "vitest";
import { issueInput, questionInput, setup } from "./helpers.ts";

const extraction = { title: "Retry the Linear sync", body: "It stops after one error.", team: "WT" } as const;

describe("in progress", () => {
  it("lists the watches that are not done, newest first, with the title of the issue or the prompt", async () => {
    const { client } = setup();
    await client.issues.upsert([issueInput({ key: "WT-1", title: "Sync the issues", status: "In Progress" })]);
    const first = await client.watches.create({ issue: "WT-1" });
    const done = await client.watches.create({ prompt: "Explore", issue: "WT-2" });
    await client.runs.update(done.run.id, { status: "done" });
    await client.watches.done(done.watch.id);
    const free = await client.watches.create({ prompt: "Look at the logs" });
    // No synced row for WT-3.
    const unsynced = await client.watches.create({ issue: "WT-3" });

    const rows = await client.inProgress.list();
    expect(rows.map((r) => r.id)).toEqual([unsynced.watch.id, free.watch.id, first.watch.id]);
    expect(rows[2]).toMatchObject({ issueTitle: "Sync the issues", issueStatus: "In Progress", prompt: "" });
    expect(rows[1]).toMatchObject({ issue: null, issueTitle: null, issueStatus: null, prompt: "Look at the logs" });
    expect(rows[0]).toMatchObject({ issue: "WT-3", issueTitle: null, issueStatus: null });
  });

  it("counts the runs, and gives the newest run with its session and the newest pull request", async () => {
    const { client } = setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(run.id, { status: "done", prUrl: "https://github.com/buzdyk/watchtower/pull/1" });
    const dev = await client.runs.create({ watchId: watch.id, kind: "implementation" });
    const session = await client.sessions.create({ issue: "WT-1", kind: "implementation", summary: "Writing the tests" });
    await client.runs.update(dev.id, { status: "running", sessionId: session.id });

    const [row] = await client.inProgress.list();
    expect(row).toMatchObject({
      runCount: 2,
      prUrl: "https://github.com/buzdyk/watchtower/pull/1",
      latestRun: {
        id: dev.id,
        status: "running",
        session: { id: session.id, status: "running", summary: "Writing the tests", lastHeartbeatAt: session.lastHeartbeatAt },
      },
    });
  });

  it("gives a run without a session a null session", async () => {
    const { client } = setup();
    await client.watches.create({ issue: "WT-1" });
    const [row] = await client.inProgress.list();
    expect(row).toMatchObject({ runCount: 1, prUrl: null, latestRun: { status: "queued", session: null } });
  });

  it("counts the open questions and the unfiled extractions, and tells when a message waits", async () => {
    const { client } = setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" });
    const session = await client.sessions.create({ issue: "WT-1", kind: "scoping" });
    await client.runs.update(run.id, { status: "running", sessionId: session.id });
    await client.sessions.update(session.id, { status: "running", sdkSessionId: "sdk-1" });
    expect((await client.inProgress.list())[0]).toMatchObject({ openQuestions: 0, unfiledExtractions: 0, messageWaits: false });

    const asked = await client.questions.create(questionInput(session.id));
    await client.questions.create(questionInput(session.id));
    await client.questions.answer(asked.id, { optionKey: "a" });
    const kept = await client.extractions.record({ sessionId: session.id, ...extraction });
    const dropped = await client.extractions.record({ sessionId: session.id, ...extraction });
    await client.extractions.drop(dropped.id);
    await client.watches.addMessage(watch.id, { text: "Use SQLite." });

    expect(kept.status).toBe("unfiled");
    expect((await client.inProgress.list())[0]).toMatchObject({ openQuestions: 1, unfiledExtractions: 1, messageWaits: true });
  });
});
