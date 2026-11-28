import { describe, expect, it } from "vitest";
import { RELEASE_TEST_BRANCH } from "@watchtower/contract";
import { issueInput, questionInput, setup, syncTodo } from "./helpers.ts";

const extraction = { title: "Retry the Linear sync", body: "It stops after one error.", team: "WT" } as const;

describe("in progress", () => {
  it("lists the watches that are not done, newest first, with the title of the issue and no prompt", async () => {
    const { client, call, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1", title: "Sync the issues", status: "In Progress" })]);
    const first = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const done = await client.watches.create({ prompt: "Explore", issue: "WT-2" }, { team: "WT" });
    await client.runs.update(done.run.id, { status: "done" });
    await client.watches.done(done.watch.id);
    const free = await client.watches.create({ issue: "WT-4", prompt: "Look at the logs" }, { team: "WT" });
    // No synced row for WT-3 and WT-4.
    const unsynced = await client.watches.create({ issue: "WT-3" }, { team: "WT" });

    const rows = await client.inProgress.list();
    expect(rows.map((r) => r.id)).toEqual([unsynced.watch.id, free.watch.id, first.watch.id]);
    expect(rows[2]).toMatchObject({ issueTitle: "Sync the issues", issueStatus: "In Progress" });
    expect(rows[1]).toMatchObject({ issue: "WT-4", issueTitle: null, issueStatus: null });
    expect(rows[0]).toMatchObject({ issue: "WT-3", issueTitle: null, issueStatus: null });
    // No page reads the prompt of the first run: a watch without an issue is an ops or a check watch, with an empty
    // prompt (ADR 0038). The body of the api, not the client: the parse of the client drops a key that the contract
    // does not have.
    const { body } = await call("GET", "/in-progress");
    expect(body).toHaveLength(3);
    for (const row of body as object[]) expect(row).not.toHaveProperty("prompt");
  });

  it("counts the runs, and gives the newest run with its heartbeat, and the pull request of the watch", async () => {
    const { client } = await setup();
    await syncTodo(client);
    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.setPr(watch.id, { prUrl: "https://github.com/buzdyk/watchtower/pull/1" });
    const dev = await client.runs.create({ watchId: watch.id, kind: "dev" });
    await client.runs.update(dev.id, { status: "running" });
    const beat = await client.runs.heartbeat(dev.id);

    const [row] = await client.inProgress.list();
    expect(row).toMatchObject({
      runCount: 2,
      // Only the runs with status done: the running run is not done.
      doneRuns: 1,
      prUrl: "https://github.com/buzdyk/watchtower/pull/1",
      latestRun: { id: dev.id, status: "running", lastHeartbeatAt: beat.lastHeartbeatAt },
    });
  });

  // A run gets its branch at the start of its turn: a new run of the test watch has no branch while it is queued. The
  // runner reads the branch of the watch to leave the test PR out of max_open_prs (ADR 0027).
  it("gives the branch of the newest run that has a branch as the branch of the watch", async () => {
    const { client } = await setup();
    await syncTodo(client);
    const { watch, run } = await client.watches.create({ issue: "WT-1", kind: "handoff", branch: RELEASE_TEST_BRANCH, stopFirstRun: true }, { team: "WT" });
    expect(run.branch).toBe(RELEASE_TEST_BRANCH);
    const newer = await client.runs.create({ watchId: watch.id, kind: "handoff" });
    await client.runs.update(newer.id, { status: "done", branch: "wt-1-newer" });
    const newest = await client.runs.create({ watchId: watch.id, kind: "handoff" });
    expect(newest.branch).toBeNull();

    const [row] = await client.inProgress.list();
    expect(row).toMatchObject({ runCount: 3, branch: "wt-1-newer", latestRun: { id: newest.id, status: "queued", branch: null } });
  });

  // The web shows the test watch in its own line and with its label (ADR 0027). The body of the api, not the client:
  // the parse of the client gives false when the body has no testPr.
  it("gives testPr on the test watch in progress and in the done list, and false on each other watch", async () => {
    const { client, call } = await setup();
    const test = await client.watches.create({ issue: "WT-1", kind: "handoff", branch: RELEASE_TEST_BRANCH, stopFirstRun: true }, { team: "WT" });
    const other = await client.watches.create({ issue: "WT-2" }, { team: "WT" });
    const open = (await call("GET", "/in-progress")).body as { id: string; testPr?: boolean }[];
    expect(new Map(open.map((r) => [r.id, r.testPr]))).toEqual(new Map([[test.watch.id, true], [other.watch.id, false]]));
    await client.runs.update(other.run.id, { status: "done" });
    for (const id of [test.watch.id, other.watch.id]) await client.watches.done(id);
    const done = (await call("GET", "/done")).body as { kind: string; watch?: { id: string; testPr?: boolean } }[];
    const watches = done.flatMap((r) => (r.kind === "watch" && r.watch ? [[r.watch.id, r.watch.testPr] as const] : []));
    expect(new Map(watches)).toEqual(new Map([[test.watch.id, true], [other.watch.id, false]]));
  });

  it("gives a watch whose runs have no branch no branch", async () => {
    const { client } = await setup();
    await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const [row] = await client.inProgress.list();
    expect(row).toMatchObject({ branch: null, latestRun: { branch: null } });
  });

  it("gives a run that did not start no heartbeat", async () => {
    const { client } = await setup();
    await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const [row] = await client.inProgress.list();
    expect(row).toMatchObject({ runCount: 1, doneRuns: 0, prUrl: null, latestRun: { status: "queued", lastHeartbeatAt: null } });
  });

  it("counts the open questions and the unfiled extractions, and tells when a message waits", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "running", sdkSessionId: "sdk-1" });
    await client.runs.heartbeat(run.id);
    expect((await client.inProgress.list())[0]).toMatchObject({ openQuestions: 0, unfiledExtractions: 0, messageWaits: false });

    const asked = await client.questions.create(questionInput(run.id));
    await client.questions.create(questionInput(run.id));
    await client.questions.answer(asked.id, { optionKey: "a" });
    const kept = await client.extractions.record({ runId: run.id, ...extraction });
    const dropped = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.drop(dropped.id);
    await client.watches.addMessage(watch.id, { text: "Use SQLite." });

    expect(kept.status).toBe("unfiled");
    expect((await client.inProgress.list())[0]).toMatchObject({ openQuestions: 1, unfiledExtractions: 1, messageWaits: true });
  });
});
