import { ApiRequestError, type DraftDoc, type MarkDraftDoc, type ScopingDraft } from "@watchtower/contract";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { LinearDeletedIdError, LinearLastingError, type LinearIssue } from "../src/linear.ts";
import { changedIssues, epicMember, publishedIssues, publishId, textHash } from "../src/publish.ts";
import { fixedSettings } from "../src/config.ts";
import { createRunner, type RunnerDeps } from "../src/runner.ts";
import { POST_TIMEOUT_MS } from "../src/post.ts";
import {
  deferred,
  draft,
  draftDoc,
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeQuery,
  fakeWorktrees,
  init,
  issue,
  message,
  question,
  result,
  run,
  RUNNER_ID,
  settled,
  storeSettings,
  TEST_LEASE,
  wakeup,
  memoryBundleFs,
  fakeProcesses,
} from "./fakes.ts";

const read = "2026-10-22T09:00:00.000Z";
const later = "2026-10-23T09:00:00.000Z";
const spec = "## What\nStore the runs.";

// The epic WT-12 with the children WT-13 and WT-14, as the run read it.
const epic = () => [
  issue({ key: "WT-12", status: "Scoping" }),
  issue({ key: "WT-13", status: "Backlog" }),
  issue({ key: "WT-14", status: "Backlog" }),
];

// The draft: WT-12 updated, WT-13 canceled, new-a created and blocked by WT-14, WT-14 has no doc.
function drafted(over: Partial<ScopingDraft> = {}): ScopingDraft {
  return draft({
    members: epic().map(epicMember),
    docs: [
      draftDoc({ ref: "WT-12", markdown: spec }),
      draftDoc({ ref: "WT-13", action: "cancel", title: "Old", markdown: "", linearUpdatedAt: read }),
      draftDoc({ ref: "new-a", action: "create", title: "Retry", markdown: spec, blockedBy: ["WT-14"], linearUpdatedAt: null }),
    ],
    ...over,
  });
}

// The Markdown that the fake Linear stores for the Markdown it gets.
const stored = (markdown: string) => markdown.replace(/^\* /gm, "- ");

const STEP_COLUMN = { create: "linearKey", write: "writtenAt", relate: "relatedAt", move: "publishedAt" } as const;

// A runner with a draft store and a Linear that keep their state, as the API and Linear would.
function setup(start: ScopingDraft = drafted(), env: NodeJS.ProcessEnv = {}, over: Partial<RunnerDeps> = {}) {
  const { fake, client } = fakeClient();
  const linear = fakeLinear();
  // turnFails: the next agent turn throws. onTurn: the tool calls of the agent in its turn.
  const agent: { turnFails: boolean; onTurn?: (call: (name: string, args: Record<string, unknown>) => Promise<unknown>) => Promise<void> } = {
    turnFails: false,
  };
  const { query, toolset, calls } = fakeQuery(async function* ({ call }) {
    yield init("sdk-1");
    await agent.onTurn?.(call);
    if (agent.turnFails) throw new Error("Claude API 500");
    yield result();
  });
  const logs: string[] = [];
  const state = { draft: structuredClone(start), pending: [wakeup({ id: "w1", reason: "scoping-complete", refId: "WT-12" })] };
  // Linear: the issues of the epic. A write changes updatedAt, as in Linear.
  const issues = new Map<string, LinearIssue>(epic().map((i) => [i.key, { ...i, updatedAt: read }]));
  // Each write gets a later updatedAt, and the fake returns it as Linear does.
  let clock = 0;
  const touch = (key: string, over: Partial<LinearIssue> = {}) => {
    const updatedAt = new Date(Date.parse(later) + ++clock).toISOString();
    const found = issues.get(key);
    if (found) issues.set(key, { ...found, ...over, updatedAt });
    return updatedAt;
  };
  linear.getIssue.mockImplementation(async (key) => issues.get(key)!);
  linear.children.mockImplementation(async () => [...issues.values()].filter((i) => i.key !== "WT-12"));
  // The write puts the description, and the title when given, in the issue, as Linear does. Like Linear, the
  // fake stores Markdown that is not always the Markdown it got: a "*" list marker becomes "-".
  linear.setDescription.mockImplementation(async (key, markdown, title) => {
    const updatedAt = touch(key, { description: stored(markdown), ...(title !== undefined ? { title } : {}) });
    const { title: kept, description } = issues.get(key)!;
    return { updatedAt, title: kept, description };
  });
  linear.setStatus.mockImplementation(async (key, status) => touch(key, { status }));
  linear.setBlockedBy.mockImplementation(async (key) => touch(key));
  linear.createIssue.mockImplementation(async (input) => {
    if (!linear.created.has(input.id)) {
      const key = `WT-${200 + linear.created.size}`;
      linear.created.set(input.id, key);
      issues.set(key, issue({ key, title: input.title, description: stored(input.description), updatedAt: later }));
    }
    return linear.created.get(input.id)!;
  });

  fake.wakeups.pending.mockImplementation(async () => state.pending);
  fake.wakeups.ack.mockImplementation(async (id: string) => {
    state.pending = state.pending.filter((w) => w.id !== id);
    return wakeup({ id });
  });
  fake.runs.get.mockResolvedValue(run({ kind: "scoping", status: "waiting", sdkSessionId: "sdk-1" }));
  fake.drafts.get.mockImplementation(async () => structuredClone(state.draft));
  fake.drafts.markDoc.mockImplementation(async (_root: string, ref: string, input: MarkDraftDoc) => {
    const doc = state.draft.docs.find((d) => d.ref === ref)!;
    (doc as Record<keyof DraftDoc, unknown>)[STEP_COLUMN[input.step]] = input.linearKey ?? later;
    if (input.linearUpdatedAt) doc.linearUpdatedAt = input.linearUpdatedAt;
    // As the API: the hash of a write goes on the member of the issue of the doc.
    const key = ref.startsWith("new-") ? doc.linearKey : ref;
    if (input.textHash) {
      state.draft.members = state.draft.members.map((m) => (m.key === key ? { ...m, textHash: input.textHash! } : m));
    }
    return structuredClone(state.draft);
  });
  // As the API: a failure ends only a publish whose wakeup is pending.
  fake.drafts.failPublish.mockImplementation(async (_root, input) => {
    if (!state.pending.some((w) => w.id === input.wakeupId)) {
      throw new ApiRequestError(409, { error: "the publish of the wakeup already ended" });
    }
    state.pending = state.pending.filter((w) => w.id !== input.wakeupId);
    state.draft.publishFailure = input.failure;
    return structuredClone(state.draft);
  });
  fake.drafts.published.mockImplementation(async (_root, input) => {
    state.pending = state.pending.filter((w) => w.id !== input.wakeupId);
    state.draft.completedAt = later;
    state.draft.publishFailure = null;
    return structuredClone(state.draft);
  });
  // As the API: the run of the draft keeps the failure, and a new run clears it.
  fake.drafts.open.mockImplementation(async (_root, input) => {
    if (input.runId !== state.draft.runId) state.draft.publishFailure = null;
    state.draft.runId = input.runId;
    state.draft.members = input.members;
    return structuredClone(state.draft);
  });
  fake.drafts.readChanges.mockImplementation(async () => {
    state.draft.publishFailure = null;
    return structuredClone(state.draft);
  });
  // As the API: an issue key needs a member, a cancel of a "new-" ref needs its issue, and a save keeps
  // the issue that the publish made.
  fake.drafts.save.mockImplementation(async (_root, input) => {
    const linearKey = state.draft.docs.find((d) => d.ref === input.ref)?.linearKey ?? null;
    const refused = input.ref.startsWith("new-")
      ? input.action === "cancel" && !linearKey && `${input.ref} is not in Linear: drop it`
      : !state.draft.members.some((m) => m.key === input.ref) && `${input.ref} is not in the epic`;
    if (refused) {
      throw new ApiRequestError(400, { error: "validation failed", issues: [{ path: "ref", message: refused }] });
    }
    const doc = draftDoc({ ref: input.ref, action: input.action, title: input.title, markdown: input.markdown ?? "", linearKey });
    state.draft.docs = [...state.draft.docs.filter((d) => d.ref !== input.ref), doc];
    return structuredClone(state.draft);
  });
  const runner = createRunner({
    processes: fakeProcesses(),
    team: "WT",
    bundleFs: memoryBundleFs(),
    lease: TEST_LEASE,
    client,
    query,
    toolset,
    linear,
    github: fakeGitHub(),
    worktrees: fakeWorktrees(),
    env,
    log: (line) => logs.push(line),
    ...over,
  });
  // The user clicks "Scoping complete" again. As the API, the click keeps the changes that the agent did not
  // read yet.
  const click = (id: string) => {
    if (!state.draft.publishFailure?.changed.length) state.draft.publishFailure = null;
    state.pending = [wakeup({ id, reason: "scoping-complete", runId: state.draft.runId, refId: "WT-12" })];
  };
  const publish = async () => {
    await runner.poll();
    await runner.idle();
  };
  return { fake, linear, calls, logs, state, issues, agent, runner, click, publish };
}

describe("publish of a draft", () => {
  it("creates, writes, relates and moves each doc in order, then ends the run done, with no model call", async () => {
    const { fake, linear, calls, state, publish } = setup();
    await publish();
    expect(calls).toHaveLength(0);
    expect(linear.createIssue).toHaveBeenCalledTimes(1);
    expect(linear.createIssue).toHaveBeenCalledWith({
      id: publishId("WT-12", "new-a"),
      team: "WT",
      title: "Retry",
      description: spec,
      status: "Backlog",
      parent: "WT-12",
    });
    // Step 2 writes the spec of new-a also after the create, and a cancel has no spec.
    expect(linear.setDescription.mock.calls).toEqual([
      ["WT-12", spec, undefined],
      ["WT-200", spec, "Retry"],
    ]);
    expect(linear.setBlockedBy.mock.calls).toEqual([["WT-200", ["WT-14"]]]);
    expect(linear.setStatus.mock.calls).toEqual([
      ["WT-12", "Todo"],
      ["WT-13", "Canceled"],
      ["WT-200", "Todo"],
    ]);
    expect(state.draft.docs.find((d) => d.ref === "new-a")?.linearKey).toBe("WT-200");
    expect(state.draft.docs.every((d) => d.publishedAt !== null)).toBe(true);
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", error: null });
    expect(fake.drafts.published).toHaveBeenCalledWith("WT-12", { runId: "run1", wakeupId: "w1" });
    expect(state.draft.completedAt).not.toBeNull();
    expect(state.pending).toEqual([]);
  });

  it("writes the spec of an issue In Progress or Done, and keeps its status", async () => {
    const start = drafted({ docs: [draftDoc({ ref: "WT-12", markdown: spec }), draftDoc({ ref: "WT-13" }), draftDoc({ ref: "WT-14" })] });
    const { fake, linear, state, issues, publish } = setup(start);
    issues.set("WT-13", { ...issues.get("WT-13")!, status: "In Progress" });
    issues.set("WT-14", { ...issues.get("WT-14")!, status: "Done" });
    await publish();
    expect(state.draft.publishFailure).toBeNull();
    expect(linear.setDescription.mock.calls.map(([key]) => key)).toEqual(["WT-12", "WT-13", "WT-14"]);
    expect(linear.setStatus.mock.calls).toEqual([["WT-12", "Todo"]]);
    expect(issues.get("WT-13")!.status).toBe("In Progress");
    expect(state.draft.docs.every((d) => d.publishedAt !== null)).toBe(true);
    expect(state.draft.completedAt).not.toBeNull();
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", error: null });
  });

  it("goes on from step 3 after a failure there: no second issue, each description written once", async () => {
    const { fake, linear, state, click, publish } = setup();
    linear.setBlockedBy.mockRejectedValueOnce(new Error("Linear could not make WT-14 block WT-200: HTTP 503"));
    await publish();
    expect(state.draft.publishFailure).toEqual({
      step: "relate",
      ref: "new-a",
      error: "Linear could not make WT-14 block WT-200: HTTP 503",
      changed: [],
    });
    expect(state.pending).toEqual([]);
    expect(state.draft.completedAt).toBeNull();
    // The run stays waiting.
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();

    click("w2");
    await publish();
    // The publish wrote WT-12 and new-a, so their new updatedAt is not a change of someone else.
    expect(state.draft.publishFailure).toBeNull();
    expect(linear.createIssue).toHaveBeenCalledTimes(1);
    expect(linear.setDescription.mock.calls.map(([key]) => key)).toEqual(["WT-12", "WT-200"]);
    expect(linear.setBlockedBy).toHaveBeenCalledTimes(2);
    expect(state.draft.completedAt).not.toBeNull();
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", error: null });
  });

  it("finds the issue of a create whose key the API did not store, and creates no second issue", async () => {
    const { fake, linear, state, click, publish } = setup();
    fake.drafts.markDoc.mockRejectedValueOnce(new Error("HTTP 503"));
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "create", ref: "new-a" });
    expect(state.draft.docs.find((d) => d.ref === "new-a")?.linearKey).toBeNull();

    click("w2");
    await publish();
    // The child WT-200 is the one that the first click made, not a change of someone else.
    expect(state.draft.publishFailure).toBeNull();
    expect(state.draft.completedAt).not.toBeNull();
    expect(linear.created.size).toBe(1);
    expect(state.draft.docs.find((d) => d.ref === "new-a")?.linearKey).toBe("WT-200");
  });

  it("writes the doc saved again to the issue of an earlier click when the find misses it and the create returns it", async () => {
    const { fake, linear, state, issues, click, publish } = setup();
    // The first click makes WT-200 with the old spec, and the API does not store its key.
    fake.drafts.markDoc.mockRejectedValueOnce(new Error("HTTP 503"));
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "create", ref: "new-a" });
    expect(issues.get("WT-200")!.description).toBe(spec);

    // A new scoping run reads WT-200 as a member, and saves new-a again with a new spec.
    state.draft.runId = "run2";
    state.draft.members = [...issues.values()].map(epicMember);
    const markdown = `${spec}\nAnd the logs.`;
    await fake.drafts.save("WT-12", { runId: "run2", turn: "t2", ref: "new-a", action: "create", title: "Retry", markdown, blockedBy: [] });
    // The find misses the issue of the first click, and the create returns it with its old text.
    linear.findIssue.mockResolvedValueOnce(null);
    click("w2");
    await publish();
    expect(state.draft.publishFailure).toBeNull();
    expect(state.draft.completedAt).not.toBeNull();
    expect(linear.created.size).toBe(1);
    expect(issues.get("WT-200")!.description).toBe(markdown);
    expect(linear.setDescription.mock.calls.filter(([key]) => key === "WT-200")).toEqual([["WT-200", markdown, "Retry"]]);
    expect(state.draft.docs.find((d) => d.ref === "new-a")).toMatchObject({ linearKey: "WT-200", writtenAt: later });
  });

  it("tells to save the doc under a new ref on each click when the issue with its id is deleted", async () => {
    const { linear, state, click, publish } = setup();
    // Someone deleted the issue of new-a in Linear after the API lost its key.
    const deleted = 'Linear could not create the issue "Retry": WT-200 has this id and is deleted.';
    linear.createIssue.mockRejectedValue(new LinearDeletedIdError(deleted));
    const failure = {
      step: "create",
      ref: "new-a",
      error: `${deleted} Save the doc of new-a under a new ref, then drop new-a.`,
      changed: [],
    };
    await publish();
    expect(state.draft.publishFailure).toEqual(failure);
    click("w2");
    await publish();
    expect(state.draft.publishFailure).toEqual(failure);
    expect(linear.setDescription).not.toHaveBeenCalled();
  });

  it("gives the error of another lasting error of the create as it is", async () => {
    const { linear, state, publish } = setup();
    linear.createIssue.mockRejectedValue(new LinearLastingError('Linear team WT has no status "Backlog".'));
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "create", error: 'Linear team WT has no status "Backlog".' });
  });

  it("creates no second issue for a doc after a later run takes the draft", async () => {
    const { fake, linear, state, issues, click, publish } = setup();
    fake.drafts.markDoc.mockRejectedValueOnce(new Error("HTTP 503"));
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "create", ref: "new-a" });

    // A new scoping run of the root opens the draft with the epic as Linear has it now.
    state.draft.runId = "run2";
    state.draft.members = [...issues.values()].map(epicMember);
    click("w2");
    await publish();
    expect(state.draft.publishFailure).toBeNull();
    expect(linear.createIssue).toHaveBeenCalledTimes(1);
    expect(state.draft.docs.find((d) => d.ref === "new-a")?.linearKey).toBe("WT-200");
  });

  it("moves the issue of a create doc that is saved as cancel to Canceled, and creates nothing", async () => {
    // An earlier publish made new-a in Linear as WT-200. Then the agent saved new-a as cancel.
    const start = drafted();
    start.docs[2] = draftDoc({ ref: "new-a", action: "cancel", title: "Retry", markdown: "", linearKey: "WT-200", linearUpdatedAt: null });
    const { linear, state, issues, publish } = setup(start);
    issues.set("WT-200", issue({ key: "WT-200", title: "Retry", updatedAt: later }));
    await publish();
    expect(state.draft.publishFailure).toBeNull();
    expect(linear.findIssue).not.toHaveBeenCalled();
    expect(linear.createIssue).not.toHaveBeenCalled();
    expect(linear.setDescription.mock.calls).toEqual([["WT-12", spec, undefined]]);
    expect(linear.setBlockedBy).not.toHaveBeenCalled();
    expect(linear.setStatus.mock.calls).toEqual([
      ["WT-12", "Todo"],
      ["WT-13", "Canceled"],
      ["WT-200", "Canceled"],
    ]);
    expect(state.draft.completedAt).not.toBeNull();
  });

  it("does not read its own write as a change when the agent saves a written doc again", async () => {
    const { fake, linear, state, issues, click, publish } = setup();
    linear.setBlockedBy.mockRejectedValueOnce(new Error("HTTP 503"));
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "relate", ref: "new-a", changed: [] });
    // Linear holds the text of the write, and the member of WT-12 holds its hash.
    expect(issues.get("WT-12")!.description).toBe(spec);
    expect(state.draft.members[0]).toEqual({ key: "WT-12", updatedAt: read, textHash: textHash({ title: epic()[0]!.title, description: spec }) });

    // A chat turn saves WT-12 again. The API clears the steps of the doc, so the next publish checks WT-12.
    const markdown = `${spec}\nAnd the logs.`;
    await fake.drafts.save("WT-12", { runId: "run1", turn: "t2", ref: "WT-12", action: "update", title: "", markdown, blockedBy: [] });
    expect(state.draft.docs.find((d) => d.ref === "WT-12")?.writtenAt).toBeNull();
    click("w2");
    await publish();
    expect(state.draft.publishFailure).toBeNull();
    expect(state.draft.completedAt).not.toBeNull();
    expect(linear.setDescription.mock.calls.filter(([key]) => key === "WT-12")).toEqual([
      ["WT-12", spec, undefined],
      ["WT-12", markdown, undefined],
    ]);
  });

  it("does not read its own write to the issue of a create doc as a change when that issue is a member", async () => {
    // An earlier publish made new-a in Linear as WT-200, and a later open read WT-200 as a member.
    const start = drafted();
    const created = issue({ key: "WT-200", title: "Retry", status: "Backlog", updatedAt: read });
    start.members = [...start.members, epicMember(created)];
    start.docs[2] = { ...start.docs[2]!, linearKey: "WT-200" };
    const { fake, linear, state, issues, click, publish } = setup(start);
    issues.set("WT-200", created);
    linear.setBlockedBy.mockRejectedValueOnce(new Error("HTTP 503"));
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "relate", ref: "new-a", changed: [] });

    // A chat turn saves new-a again. The save keeps WT-200, and the next publish checks it.
    await fake.drafts.save("WT-12", { runId: "run1", turn: "t2", ref: "new-a", action: "create", title: "Retry", markdown: `${spec}\nAnd the logs.`, blockedBy: [] });
    click("w2");
    await publish();
    expect(state.draft.publishFailure).toBeNull();
    expect(state.draft.completedAt).not.toBeNull();
    expect(linear.createIssue).not.toHaveBeenCalled();
    expect(linear.setDescription.mock.calls.filter(([key]) => key === "WT-200")).toHaveLength(2);
  });

  it("does not read its own write as a change when Linear stores other Markdown than the write sent", async () => {
    const list = "## What\n* Store the runs.";
    const start = drafted();
    start.docs[0] = draftDoc({ ref: "WT-12", markdown: list });
    const { fake, linear, state, issues, click, publish } = setup(start);
    linear.setBlockedBy.mockRejectedValueOnce(new Error("HTTP 503"));
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "relate", ref: "new-a", changed: [] });
    // Linear holds other Markdown than the write sent, and the member of WT-12 holds the hash of that text.
    expect(issues.get("WT-12")!.description).toBe("## What\n- Store the runs.");
    expect(state.draft.members[0]!.textHash).toBe(textHash(issues.get("WT-12")!));

    await fake.drafts.save("WT-12", { runId: "run1", turn: "t2", ref: "WT-12", action: "update", title: "", markdown: `${list}\n* And the logs.`, blockedBy: [] });
    click("w2");
    await publish();
    expect(state.draft.publishFailure).toBeNull();
    expect(state.draft.completedAt).not.toBeNull();
  });

  it("counts a title change in Linear between the check and the write of a doc with no title", async () => {
    const { fake, linear, state, issues, click, publish } = setup();
    // Someone changes the title of WT-12 in Linear after the check reads it, and before the write.
    const write = linear.setDescription.getMockImplementation()!;
    linear.setDescription.mockImplementationOnce(async (key, markdown, title) => {
      issues.set(key, { ...issues.get(key)!, title: "Edited in Linear" });
      return write(key, markdown, title);
    });
    linear.setBlockedBy.mockRejectedValueOnce(new Error("HTTP 503"));
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "relate", ref: "new-a", changed: [] });
    expect(issues.get("WT-12")).toMatchObject({ title: "Edited in Linear", description: spec });
    // The write sent no title, so the mark gives no hash: the member keeps the hash of the read.
    expect(state.draft.members[0]).toEqual(epicMember(epic()[0]!));

    await fake.drafts.save("WT-12", { runId: "run1", turn: "t2", ref: "WT-12", action: "update", title: "", markdown: `${spec}\nAnd the logs.`, blockedBy: [] });
    click("w2");
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "check", changed: ["WT-12"] });
    expect(state.draft.completedAt).toBeNull();
    expect(linear.setDescription.mock.calls.filter(([key]) => key === "WT-12")).toHaveLength(1);
  });

  it("stops the retry at the check when someone edits an issue in Linear after the write", async () => {
    const { linear, state, issues, click, publish } = setup();
    linear.setBlockedBy.mockRejectedValueOnce(new Error("HTTP 503"));
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "relate", ref: "new-a", changed: [] });

    // Someone edits WT-12 in Linear after the write of the first click.
    issues.set("WT-12", { ...issues.get("WT-12")!, description: "Edited in Linear.", updatedAt: later });
    linear.setBlockedBy.mockClear();
    linear.setStatus.mockClear();
    click("w2");
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "check", changed: ["WT-12"] });
    expect(state.draft.completedAt).toBeNull();
    expect(linear.setBlockedBy).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it("does not read the issue of a create doc as a change after a later run took the draft and the doc is saved again", async () => {
    const start = drafted();
    start.docs[2] = { ...start.docs[2]!, markdown: "* Retry the run." };
    const { fake, linear, state, issues, click, publish } = setup(start);
    // The first click makes WT-200, and the API does not store its key.
    fake.drafts.markDoc.mockRejectedValueOnce(new Error("HTTP 503"));
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "create", ref: "new-a" });

    // A new scoping run opens the draft with the epic as Linear has it now: WT-200 is a member.
    state.draft.runId = "run2";
    state.draft.members = [...issues.values()].map(epicMember);
    linear.setBlockedBy.mockRejectedValueOnce(new Error("HTTP 503"));
    click("w2");
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "relate", ref: "new-a", changed: [] });
    // The second click found WT-200 and wrote its spec. The member holds the hash of the text that Linear stored.
    expect(state.draft.members.find((m) => m.key === "WT-200")!.textHash).toBe(textHash(issues.get("WT-200")!));

    await fake.drafts.save("WT-12", { runId: "run2", turn: "t2", ref: "new-a", action: "create", title: "Retry", markdown: "* Retry the run.\n* And the logs.", blockedBy: [] });
    click("w3");
    await publish();
    expect(state.draft.publishFailure).toBeNull();
    expect(state.draft.completedAt).not.toBeNull();
    expect(linear.createIssue).toHaveBeenCalledTimes(1);
  });

  it("writes nothing when the issue of a cancel started in Linear, also with the same text", async () => {
    const { fake, linear, state, issues, publish } = setup();
    issues.set("WT-13", { ...issues.get("WT-13")!, status: "In Progress", updatedAt: later });
    await publish();
    expect(state.draft.publishFailure).toEqual({
      step: "check",
      ref: "WT-13",
      error:
        "WT-13 is In Progress in Linear, and a cancel moves only an issue in Backlog, Scoping or Todo. Tell the agent to keep WT-13, or move it back in Linear.",
      changed: [],
    });
    expect(linear.createIssue).not.toHaveBeenCalled();
    expect(linear.setDescription).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(fake.runs.update).not.toHaveBeenCalled();
  });

  it("cancels an issue in Todo", async () => {
    const { linear, state, issues, publish } = setup();
    issues.set("WT-13", { ...issues.get("WT-13")!, status: "Todo", updatedAt: later });
    await publish();
    expect(state.draft.publishFailure).toBeNull();
    expect(linear.setStatus).toHaveBeenCalledWith("WT-13", "Canceled");
  });

  it("writes nothing when an issue changed in Linear after the run read it", async () => {
    const { fake, linear, state, issues, publish } = setup();
    issues.set("WT-13", { ...issues.get("WT-13")!, description: "Edited in Linear.", updatedAt: later });
    await publish();
    expect(state.draft.publishFailure).toEqual({
      step: "check",
      ref: null,
      error: "WT-13 changed in Linear after the run read the epic.",
      changed: ["WT-13"],
    });
    expect(linear.createIssue).not.toHaveBeenCalled();
    expect(linear.setDescription).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(state.pending).toEqual([]);
  });

  // The user closed the root in Linear during the turn, before the sync stored the new status.
  it.each([
    // A closed status with no closedAt: the check reads the status name.
    ["Done", { status: "Done", closedAt: null }],
    ["Canceled", { status: "Canceled", closedAt: null }],
    ["Duplicate", { status: "Duplicate", closedAt: null }],
    // An open status with a closedAt: the check reads the closedAt.
    ["Scoping", { status: "Scoping", closedAt: later }],
    // Linear sent no state: getIssue gives an empty status, and the error says "closed".
    ["closed", { status: "", closedAt: later }],
  ])("writes nothing when the root is closed in Linear at the check: %s", async (status, closed) => {
    const { fake, linear, state, issues, publish } = setup();
    issues.set("WT-12", { ...issues.get("WT-12")!, ...closed });
    await publish();
    expect(state.draft.publishFailure).toEqual({
      step: "check",
      ref: "WT-12",
      error: `WT-12 is ${status} in Linear. A publish writes only to an open issue: open WT-12 again in Linear to publish.`,
      changed: [],
    });
    expect(linear.createIssue).not.toHaveBeenCalled();
    expect(linear.setDescription).not.toHaveBeenCalled();
    expect(linear.setBlockedBy).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(fake.drafts.markDoc).not.toHaveBeenCalled();
    // The run stays waiting.
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(state.pending).toEqual([]);
    expect(state.draft.completedAt).toBeNull();
  });

  it("keeps the done steps of an earlier click when the root is closed at the next check, and goes on after the root is open again", async () => {
    const { fake, linear, state, issues, click, publish } = setup();
    linear.setBlockedBy.mockRejectedValueOnce(new Error("Linear could not make WT-14 block WT-200: HTTP 503"));
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "relate", ref: "new-a" });
    const done = structuredClone(state.draft.docs);

    issues.set("WT-12", { ...issues.get("WT-12")!, status: "Canceled", closedAt: later });
    click("w2");
    await publish();
    expect(state.draft.publishFailure).toEqual({
      step: "check",
      ref: "WT-12",
      error: "WT-12 is Canceled in Linear. A publish writes only to an open issue: open WT-12 again in Linear to publish.",
      changed: [],
    });
    expect(state.draft.docs).toEqual(done);
    expect(linear.createIssue).toHaveBeenCalledTimes(1);
    expect(linear.setDescription).toHaveBeenCalledTimes(2);
    expect(linear.setBlockedBy).toHaveBeenCalledTimes(1);
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(fake.runs.update).not.toHaveBeenCalled();

    issues.set("WT-12", { ...issues.get("WT-12")!, status: "Scoping", closedAt: null });
    click("w3");
    await publish();
    expect(state.draft.publishFailure).toBeNull();
    expect(linear.createIssue).toHaveBeenCalledTimes(1);
    expect(linear.setDescription).toHaveBeenCalledTimes(2);
    expect(state.draft.completedAt).not.toBeNull();
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", error: null });
  });

  it("writes nothing when a turn after the click saved a doc with problems or asked a question", async () => {
    const problems = setup(drafted({ docs: [draftDoc({ ref: "WT-12", problems: ["The spec has no Scope."] })] }));
    await problems.publish();
    expect(problems.state.draft.publishFailure).toMatchObject({ step: "check", error: "WT-12 has problems." });
    expect(problems.linear.setStatus).not.toHaveBeenCalled();

    const asked = setup();
    asked.fake.questions.list.mockResolvedValue([question({ status: "open", answer: null })]);
    await asked.publish();
    expect(asked.state.draft.publishFailure).toMatchObject({ step: "check", error: "WT-12 has an open question." });
    expect(asked.linear.createIssue).not.toHaveBeenCalled();
  });

  // An earlier publish made new-a in Linear as WT-200. Then Linear deleted WT-200, or moved it to another parent.
  it.each([
    ["create", draftDoc({ ref: "new-a", action: "create", title: "Retry", markdown: spec, linearKey: "WT-200", linearUpdatedAt: null })],
    ["cancel", draftDoc({ ref: "new-a", action: "cancel", title: "Retry", markdown: "", linearKey: "WT-200", linearUpdatedAt: null })],
  ])("writes nothing when the issue of a %s doc is no longer a child of the epic", async (_action, doc) => {
    const start = drafted();
    start.docs[2] = doc;
    const { fake, linear, state, publish } = setup(start);
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "check", ref: null, changed: ["WT-200"] });
    expect(linear.createIssue).not.toHaveBeenCalled();
    expect(linear.setDescription).not.toHaveBeenCalled();
    expect(linear.setBlockedBy).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(fake.runs.update).not.toHaveBeenCalled();
  });

  it("tells the agent in the next turn that the issue of a new- doc is no longer a child of the epic", async () => {
    const start = drafted();
    start.docs[2] = { ...start.docs[2]!, linearKey: "WT-200" };
    const { fake, state, calls, publish } = setup(start);
    await publish();
    expect(state.draft.publishFailure?.changed).toEqual(["WT-200"]);

    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Go on." })]);
    state.pending = [wakeup({ id: "w2", reason: "chat-reply", refId: "m1" })];
    await publish();
    expect(calls[0]!.prompt).toContain("WT-200 is no longer a child of the epic. The draft drops its doc.");
    expect(calls[0]!.prompt).not.toContain("Issue: WT-200");
    expect(fake.drafts.open).toHaveBeenCalledWith("WT-12", { runId: "run1", members: epic().map(epicMember) });
  });

  it("counts a child that came into the epic in Linear as a change", async () => {
    const { state, issues, publish } = setup();
    issues.set("WT-15", issue({ key: "WT-15", updatedAt: read }));
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "check", changed: ["WT-15"] });
  });

  it("gives the changed issues to the agent with the next user message, with the members read again", async () => {
    const { fake, state, issues, calls, click, publish } = setup();
    issues.set("WT-13", { ...issues.get("WT-13")!, title: "Old, now with a new scope", updatedAt: later });
    await publish();
    expect(state.draft.publishFailure?.changed).toEqual(["WT-13"]);

    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Look at WT-13 again." })]);
    state.pending = [wakeup({ id: "w2", reason: "chat-reply", refId: "m1" })];
    await publish();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).toContain("these issues changed in Linear after you read the epic");
    expect(calls[0]!.prompt).toContain("Issue: WT-13 Old, now with a new scope");
    expect(calls[0]!.prompt).toContain("Look at WT-13 again.");
    // The run waits for the publish, not for an answer.
    expect(calls[0]!.prompt).not.toContain("Your question to the user is still open.");
    expect(fake.drafts.open).toHaveBeenCalledWith("WT-12", {
      runId: "run1",
      members: [
        { key: "WT-12", updatedAt: read, textHash: textHash(epic()[0]!) },
        { key: "WT-13", updatedAt: later, textHash: textHash({ title: "Old, now with a new scope", description: epic()[1]!.description }) },
        { key: "WT-14", updatedAt: read, textHash: textHash(epic()[2]!) },
      ],
    });
    // The draft is not published, so the run waits again.
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });

    // The members are new: the next publish finds no change.
    click("w3");
    await publish();
    expect(state.draft.completedAt).not.toBeNull();
  });

  it("gives the agent an issue that changed after the failed publish, before the members are read again", async () => {
    const { fake, state, issues, calls, publish } = setup();
    issues.set("WT-13", { ...issues.get("WT-13")!, description: "Edited in Linear.", updatedAt: later });
    await publish();
    expect(state.draft.publishFailure?.changed).toEqual(["WT-13"]);

    // The epic WT-12 has a doc, and changes in Linear after the publish stopped.
    issues.set("WT-12", { ...issues.get("WT-12")!, title: "Epic, edited in Linear", updatedAt: later });
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Go on." })]);
    state.pending = [wakeup({ id: "w2", reason: "chat-reply", refId: "m1" })];
    await publish();
    expect(calls[0]!.prompt).toContain("Issue: WT-13");
    expect(calls[0]!.prompt).toContain("Issue: WT-12 Epic, edited in Linear");
  });

  it("finds the changes again after a chat turn that failed", async () => {
    const { fake, linear, state, issues, agent, click, publish } = setup();
    issues.set("WT-13", { ...issues.get("WT-13")!, description: "Edited in Linear.", updatedAt: later });
    await publish();
    expect(state.draft.publishFailure?.changed).toEqual(["WT-13"]);

    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Look at WT-13 again." })]);
    state.pending = [wakeup({ id: "w2", reason: "chat-reply", refId: "m1" })];
    agent.turnFails = true;
    await publish();
    expect(fake.drafts.readChanges).not.toHaveBeenCalled();

    click("w3");
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "check", changed: ["WT-13"] });
    expect(linear.createIssue).not.toHaveBeenCalled();
    expect(linear.setDescription).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it("accepts a save of a child that came into the epic in the chat turn after the publish stopped on it", async () => {
    const { fake, state, issues, agent, click, publish } = setup();
    issues.set("WT-15", issue({ key: "WT-15", title: "Log the runs", updatedAt: read }));
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "check", changed: ["WT-15"] });

    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "WT-15 is new. Write its spec." })]);
    state.pending = [wakeup({ id: "w2", reason: "chat-reply", refId: "m1" })];
    let saved: unknown;
    agent.onTurn = async (call) => {
      saved = await call("save_draft", { ref: "WT-15", action: "update", title: "Log the runs", markdown: spec });
    };
    await publish();
    expect(saved).toEqual({ content: [{ type: "text", text: JSON.stringify({ ref: "WT-15", status: "saved" }) }] });
    expect(state.draft.docs.map((d) => d.ref)).toContain("WT-15");
    expect(state.draft.publishFailure).toBeNull();
  });

  it("says that the draft waits for Scoping complete when a chat turn of a draft run with no question fails", async () => {
    const { fake, state, agent, publish } = setup();
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Split WT-13." })]);
    state.pending = [wakeup({ id: "w2", reason: "chat-reply", refId: "m1" })];
    agent.turnFails = true;
    await publish();
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", {
      text: "The agent could not reply: Error: Claude API 500. The draft waits for Scoping complete.",
      note: true,
    }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
  });

  it("says only that the agent did not reply when a chat turn of a draft run with no question fails and the issue is closed", async () => {
    const { fake, state, agent, publish } = setup();
    // The user closed WT-12 in Linear, so the API gives the draft as out of date.
    state.draft.outdated = "WT-12 is Done in Linear";
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Split WT-13." })]);
    state.pending = [wakeup({ id: "w2", reason: "chat-reply", refId: "m1" })];
    agent.turnFails = true;
    await publish();
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "The agent could not reply: Error: Claude API 500.", note: true }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
  });

  it("says only that the agent did not reply when a chat turn of a draft run with no question fails and the draft cannot be read", async () => {
    const { fake, state, agent, publish } = setup();
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Split WT-13." })]);
    state.pending = [wakeup({ id: "w2", reason: "chat-reply", refId: "m1" })];
    agent.turnFails = true;
    // The run reads the draft before the turn. The reads after the failed turn fail.
    agent.onTurn = async () => {
      fake.drafts.get.mockRejectedValue(new Error("api down"));
    };
    await publish();
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "The agent could not reply: Error: Claude API 500.", note: true }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
  });

  it("says only that the agent did not reply when a chat turn of a draft run fails after a click on Scoping complete", async () => {
    const { fake, state, agent, click, publish } = setup();
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Split WT-13." })]);
    state.pending = [wakeup({ id: "w2", reason: "chat-reply", refId: "m1" })];
    agent.turnFails = true;
    // The user clicks Scoping complete in the turn. The publish starts after the turn.
    agent.onTurn = async () => {
      click("w3");
      state.draft.publishing = true;
    };
    await publish();
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "The agent could not reply: Error: Claude API 500.", note: true }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
  });

  it("says only that the agent did not reply when a chat turn of a draft run fails and the draft is complete", async () => {
    const { fake, state, agent, publish } = setup();
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Split WT-13." })]);
    state.pending = [wakeup({ id: "w2", reason: "chat-reply", refId: "m1" })];
    agent.turnFails = true;
    // The publish of the draft ends in the turn.
    agent.onTurn = async () => {
      state.draft.completedAt = "2026-10-27T00:00:00.000Z";
    };
    await publish();
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "The agent could not reply: Error: Claude API 500.", note: true }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
  });

  it("says that the answer resumes the run when a chat turn of a draft run fails before the turn of the answer", async () => {
    const { fake, state, agent, publish } = setup();
    // The user chats, then answers the question. The poll starts the chat turn, and the answer waits for it.
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Split WT-13." })]);
    state.pending = [
      wakeup({ id: "w2", reason: "chat-reply", refId: "m1" }),
      wakeup({ id: "w3", reason: "question-answered", refId: "q1" }),
    ];
    agent.turnFails = true;
    await publish();
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", {
      text: "The agent could not reply: Error: Claude API 500. Your answer resumes it.",
      note: true,
    }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
    expect(state.pending.map((w) => w.id)).toEqual(["w3"]);
  });

  it("says that the draft waits for Scoping complete when a chat turn of a draft run fails and the wakeups cannot be read", async () => {
    const { fake, state, agent, publish } = setup();
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Split WT-13." })]);
    state.pending = [wakeup({ id: "w2", reason: "chat-reply", refId: "m1" })];
    agent.turnFails = true;
    // The poll reads the wakeups before the turn. The reads after the failed turn fail.
    agent.onTurn = async () => {
      fake.wakeups.pending.mockRejectedValue(new Error("api down"));
    };
    await publish();
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", {
      text: "The agent could not reply: Error: Claude API 500. The draft waits for Scoping complete.",
      note: true,
    }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
  });

  it("says that the run still waits for the answer when a chat turn of a draft run fails and the questions cannot be read", async () => {
    const { fake, state, agent, publish } = setup();
    // The resume reads the open questions of the run first. The read after the failed turn fails.
    let reads = 0;
    fake.questions.list.mockImplementation(async (params) => {
      if (params?.runId === "run1" && params.status === "open" && ++reads > 1) throw new Error("api down");
      return [];
    });
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Split WT-13." })]);
    state.pending = [wakeup({ id: "w2", reason: "chat-reply", refId: "m1" })];
    agent.turnFails = true;
    await publish();
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", {
      text: "The agent could not reply: Error: Claude API 500. It still waits for your answer.",
      note: true,
    }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
  });

  it("says that the run still waits for the answer when a chat turn of a draft run with an open question fails", async () => {
    const { fake, state, agent, publish } = setup();
    fake.questions.list.mockResolvedValue([question({ status: "open", answer: null })]);
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Split WT-13." })]);
    state.pending = [wakeup({ id: "w2", reason: "chat-reply", refId: "m1" })];
    agent.turnFails = true;
    await publish();
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", {
      text: "The agent could not reply: Error: Claude API 500. It still waits for your answer.",
      note: true,
    }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
  });

  describe("the end of a turn of a waiting run that holds the draft (WT-1052)", () => {
    // A chat message wakes the waiting run, as the user sends it with no click on Scoping complete.
    const chatTurn = (t: ReturnType<typeof setup>) => {
      t.fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Split WT-13." })]);
      t.state.pending = [wakeup({ id: "w2", reason: "chat-reply", refId: "m1" })];
    };

    it("publishes a clean draft after a chat turn, and the run waits for the publish", async () => {
      const t = setup();
      chatTurn(t);
      await t.publish();
      expect(t.calls).toHaveLength(1);
      expect(t.fake.drafts.complete).toHaveBeenCalledExactlyOnceWith("WT-12");
      expect(t.fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
      expect(t.fake.runs.addMessage).not.toHaveBeenCalledWith("run1", expect.objectContaining({ note: true }), expect.anything());
    });

    it("leaves the run waiting for the user and logs it when the API refuses the publish after a chat turn", async () => {
      const t = setup();
      chatTurn(t);
      t.fake.drafts.complete.mockRejectedValue(new ApiRequestError(409, { error: "WT-12 has problems" }));
      await t.publish();
      expect(t.fake.drafts.complete).toHaveBeenCalledOnce();
      expect(t.fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
      expect(t.logs).toContainEqual(expect.stringMatching(/^auto-publish WT-12: .*WT-12 has problems/));
    });

    it("does not publish after a chat turn while a new chat message waits for its turn", async () => {
      const t = setup();
      chatTurn(t);
      // The user sends a second message during the turn.
      t.agent.onTurn = async () => {
        t.state.pending = [...t.state.pending, wakeup({ id: "w3", reason: "chat-reply", refId: "m2" })];
      };
      await t.publish();
      expect(t.calls).toHaveLength(1);
      expect(t.fake.drafts.complete).not.toHaveBeenCalled();
      expect(t.fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
    });

    it.each([
      ["complete", { completedAt: later }],
      ["out of date", { outdated: "WT-12 is Done in Linear" }],
    ] as const)("ends the run done after a chat turn when the draft is %s", async (_name, over) => {
      const t = setup();
      chatTurn(t);
      t.agent.onTurn = async () => {
        Object.assign(t.state.draft, over);
      };
      await t.publish();
      expect(t.fake.drafts.complete).not.toHaveBeenCalled();
      expect(t.fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: [] });
    });

    it("does not publish after a chat turn that fails, and the run waits", async () => {
      const t = setup();
      chatTurn(t);
      t.agent.turnFails = true;
      await t.publish();
      expect(t.fake.drafts.complete).not.toHaveBeenCalled();
      expect(t.fake.runs.addMessage).toHaveBeenCalledWith("run1", {
        text: "The agent could not reply: Error: Claude API 500. The draft waits for Scoping complete.",
        note: true,
      }, { timeoutMs: POST_TIMEOUT_MS });
      expect(t.fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
    });

    it("does not publish after a chat turn while a question of the run is open, and the run waits for the answer", async () => {
      const t = setup();
      chatTurn(t);
      t.fake.questions.list.mockResolvedValue([question({ status: "open", answer: null })]);
      await t.publish();
      expect(t.fake.drafts.complete).not.toHaveBeenCalled();
      expect(t.fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
    });

    it("publishes a clean draft after the restart turn of a cut chat turn, and the run waits for the publish", async () => {
      const t = setup();
      // The runner stopped in a chat turn on the waiting run. The run keeps the status from before the chat turn.
      t.fake.runs.get.mockResolvedValue(
        run({ kind: "scoping", status: "interrupted", sdkSessionId: "sdk-1", chatBefore: { status: "waiting", error: null } }),
      );
      t.state.pending = [wakeup({ id: "w2", reason: "runner-restarted", refId: "run1" })];
      await t.publish();
      expect(t.calls).toHaveLength(1);
      expect(t.calls[0]!.prompt).toMatch(/^The runner restarted before your last turn ended\./);
      expect(t.fake.drafts.complete).toHaveBeenCalledExactlyOnceWith("WT-12");
      expect(t.fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
    });
  });

  it("writes nothing when a new run took the draft after the click", async () => {
    const { fake, linear, state, publish } = setup();
    state.draft.runId = "run2";
    await publish();
    expect(state.draft.publishFailure).toMatchObject({
      step: "check",
      error: "Another run took the draft of WT-12 after the click. Publish again.",
    });
    expect(linear.getIssue).not.toHaveBeenCalled();
    expect(linear.createIssue).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(state.pending).toEqual([]);
  });

  it("acks the wakeup when the draft is gone, and writes nothing", async () => {
    const { fake, linear, state, publish } = setup();
    fake.drafts.get.mockRejectedValue(new ApiRequestError(404, { error: "draft not found" }));
    await publish();
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
    expect(state.pending).toEqual([]);
    expect(linear.getIssue).not.toHaveBeenCalled();
  });

  it("masks the runner secrets in the error of a failed step", async () => {
    const { linear, state, publish } = setup(drafted(), { LINEAR_TOKEN: "lin_api_secret" });
    linear.setBlockedBy.mockRejectedValueOnce(new Error("Linear refused the key lin_api_secret"));
    await publish();
    expect(state.draft.publishFailure).toMatchObject({ step: "relate", error: "Linear refused the key [redacted]" });
  });

  it("waits while a turn of the run is active", async () => {
    const { fake, linear, state, runner } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
    fake.runs.update.mockImplementationOnce(async () => {
      await gate;
      return run();
    });
    const publishWakeup = state.pending[0]!;
    state.pending = [wakeup({ id: "w0", reason: "chat-reply", refId: "m1" })];
    await runner.poll();
    // The resume reads the issue before the change to running (WT-674). While the turn runs, the publish waits and reads nothing.
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalled());
    const reads = linear.getIssue.mock.calls.length;
    state.pending = [publishWakeup];
    await runner.poll();
    expect(linear.getIssue).toHaveBeenCalledTimes(reads);
    release();
    await runner.idle();
    await runner.poll();
    await runner.idle();
    expect(state.draft.completedAt).not.toBeNull();
  });
});

describe("sync after a publish", () => {
  // A runner that serves with a sync interval longer than the test. The first tick syncs, then the poll
  // publishes. The fake Linear lists the issues of the epic as they are at the call.
  function served(start?: ScopingDraft, over: Partial<RunnerDeps> = {}) {
    const t = setup(start, {}, { syncMs: 60_000, ...over });
    t.linear.listIssues.mockImplementation(async () => ({
      issues: [...t.issues.values()].map((i) => ({
        key: i.key,
        team: "WT" as const,
        title: i.title,
        status: i.status,
        parent: null,
        labels: [],
        description: i.description,
        prs: [],
        closedAt: null,
        createdAt: i.updatedAt,
        updatedAt: i.updatedAt,
      })),
      gone: [],
      next: null,
    }));
    const stop = new AbortController();
    const serving = t.runner.serve(stop.signal);
    const end = async () => {
      stop.abort();
      await serving;
      await t.runner.stop();
    };
    return { ...t, end };
  }

  it("syncs the moved issues at once when a publish ends done inside the sync interval", async () => {
    const { fake, linear, end } = served();
    await vi.waitFor(() => expect(fake.drafts.published).toHaveBeenCalled());
    await vi.waitFor(() => expect(linear.listIssues).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(fake.issues.upsert).toHaveBeenCalledWith(
        expect.arrayContaining([expect.objectContaining({ key: "WT-12", status: "Todo" })]),
        expect.anything(),
      ),
    );
    await end();
  });

  it("starts one more sync after a sync in flight when a publish ends done during it", async () => {
    const { fake, linear, end } = served();
    const hang = deferred();
    const list = linear.listIssues.getMockImplementation()!;
    linear.listIssues.mockImplementationOnce(async (input) => {
      await hang.promise;
      return list(input);
    });
    await vi.waitFor(() => expect(fake.drafts.published).toHaveBeenCalled());
    expect(linear.listIssues).toHaveBeenCalledTimes(1);
    hang.resolve();
    await vi.waitFor(() => expect(linear.listIssues).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(fake.issues.upsert).toHaveBeenCalledWith(
        expect.arrayContaining([expect.objectContaining({ key: "WT-12", status: "Todo" })]),
        expect.anything(),
      ),
    );
    await end();
  });

  it("queues the dev run after the sync that starts after a sync in flight, with dev_after_scoping auto", async () => {
    const single = draft({ members: epic().map(epicMember), docs: [draftDoc({ ref: "WT-12", markdown: spec })] });
    const { fake, linear, end } = served(single, { settings: fixedSettings("WT", { devAfterScoping: "auto" }) });
    fake.runs.create.mockImplementation(async (input) => run({ id: "run9", watchId: input.watchId, kind: "dev", status: "queued" }));
    const hang = deferred();
    const list = linear.listIssues.getMockImplementation()!;
    linear.listIssues.mockImplementationOnce(async (input) => {
      await hang.promise;
      return list(input);
    });
    await vi.waitFor(() => expect(fake.drafts.published).toHaveBeenCalled());
    await settled();
    // The sync in flight read Linear before the publish: no dev run yet.
    expect(fake.runs.create).not.toHaveBeenCalled();
    hang.resolve();
    await vi.waitFor(() => expect(fake.runs.create).toHaveBeenCalledTimes(1));
    expect(linear.listIssues).toHaveBeenCalledTimes(2);
    expect(fake.issues.synced).toHaveBeenCalledTimes(2);
    expect(fake.issues.synced.mock.invocationCallOrder[1]!).toBeLessThan(fake.runs.create.mock.invocationCallOrder[0]!);
    await end();
  });

  it("queues no dev run when the sync that starts after a sync in flight fails, with one log line", async () => {
    const single = draft({ members: epic().map(epicMember), docs: [draftDoc({ ref: "WT-12", markdown: spec })] });
    const { fake, linear, logs, end } = served(single, { settings: fixedSettings("WT", { devAfterScoping: "auto" }) });
    const hang = deferred();
    const list = linear.listIssues.getMockImplementation()!;
    linear.listIssues
      .mockImplementationOnce(async (input) => {
        await hang.promise;
        return list(input);
      })
      .mockRejectedValueOnce(new Error("HTTP 503"));
    await vi.waitFor(() => expect(fake.drafts.published).toHaveBeenCalled());
    hang.resolve();
    await vi.waitFor(() => expect(logs.filter((l) => l.startsWith("queue "))).toHaveLength(1));
    expect(linear.listIssues).toHaveBeenCalledTimes(2);
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(logs.filter((l) => l.startsWith("queue "))).toEqual([
      "queue no dev run after the publish of WT-12: the sync failed or the check of the Linear team skipped it. Start the dev runs by hand.",
    ]);
    await end();
  });

  it("queues no dev run when the runner stops during the sync after the publish, with one log line", async () => {
    const single = draft({ members: epic().map(epicMember), docs: [draftDoc({ ref: "WT-12", markdown: spec })] });
    const { fake, linear, logs, end } = served(single, { settings: fixedSettings("WT", { devAfterScoping: "auto" }) });
    const list = linear.listIssues.getMockImplementation()!;
    // The first tick syncs. The sync after the publish hangs until the stop aborts it.
    linear.listIssues.mockImplementationOnce(list).mockImplementationOnce(() => new Promise(() => {}));
    await vi.waitFor(() => expect(fake.drafts.published).toHaveBeenCalled());
    await vi.waitFor(() => expect(linear.listIssues).toHaveBeenCalledTimes(2));
    await end();
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(logs.filter((l) => l.startsWith("queue "))).toEqual([
      "queue no dev run after the publish of WT-12: the runner stopped during the sync. Start the dev runs by hand.",
    ]);
    expect(logs.filter((l) => l.startsWith("sync: "))).toEqual([]);
  });

  it("starts no sync after a failed publish", async () => {
    const { fake, linear, runner, end } = served();
    linear.setBlockedBy.mockRejectedValueOnce(new Error("HTTP 503"));
    await vi.waitFor(() => expect(fake.drafts.failPublish).toHaveBeenCalled());
    await runner.idle();
    await settled();
    expect(linear.listIssues).toHaveBeenCalledTimes(1);
    await end();
  });

  // stop() comes while the publish waits for the API. The publish then ends done, and starts no sync.
  it("starts no sync when a publish ends done after stop", async () => {
    const { fake, runner, end } = served();
    const hold = deferred();
    const published = fake.drafts.published.getMockImplementation()!;
    fake.drafts.published.mockImplementationOnce(async (root, input) => {
      await hold.promise;
      return published(root, input);
    });
    await vi.waitFor(() => expect(fake.drafts.published).toHaveBeenCalled());
    expect(fake.issues.cursor).toHaveBeenCalledTimes(1);
    const stop = vi.spyOn(runner, "stop");
    const ending = end();
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
    hold.resolve();
    await ending;
    await settled();
    expect(fake.issues.cursor).toHaveBeenCalledTimes(1);
  });

  // The publish ends done during the first sync, and stop() comes before that sync ends. The sync after it
  // does not start.
  it("starts no sync after a sync in flight when stop comes during it", async () => {
    const { fake, linear, runner, end } = served();
    const hang = deferred();
    const list = linear.listIssues.getMockImplementation()!;
    linear.listIssues.mockImplementationOnce(async (input) => {
      await hang.promise;
      return list(input);
    });
    await vi.waitFor(() => expect(fake.drafts.published).toHaveBeenCalled());
    await runner.idle();
    const stop = vi.spyOn(runner, "stop");
    const ending = end();
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
    hang.resolve();
    await ending;
    await settled();
    expect(fake.issues.cursor).toHaveBeenCalledTimes(1);
  });
});

describe("changedIssues", () => {
  // The epic as Linear has it now: the issue with the key gets a later updatedAt and the fields of over.
  const now = (key?: string, over: Partial<LinearIssue> = {}) =>
    epic().map((i) => (i.key === key ? { ...i, updatedAt: later, ...over } : i));

  it("gives the sha256 hex of the title and the description as the hash", () => {
    expect(textHash({ title: "T", description: "D" })).toBe(createHash("sha256").update("T\nD").digest("hex"));
    expect(epicMember(issue({ key: "WT-12", updatedAt: read }))).toEqual({
      key: "WT-12",
      updatedAt: read,
      textHash: textHash(issue()),
    });
  });

  it.each([
    ["a comment, a relation or a status change", { status: "In Progress" }],
    ["a save of the description with the same text", {}],
  ])("does not count a member whose text is the same after %s", (_name, over) => {
    expect(changedIssues(drafted({ docs: [] }), now("WT-13", over))).toEqual([]);
  });

  // After the read, the root got a comment and a save with the same text, and its text did not change.
  it("does not count the root after a comment and a same-text description save", () => {
    const d = drafted({ docs: [] });
    expect(changedIssues(d, now("WT-12"))).toEqual([]);
  });

  it.each([
    ["title", { title: "Edited in Linear" }],
    ["description", { description: "Edited in Linear." }],
  ])("counts a member whose %s differs from the read", (_name, over) => {
    expect(changedIssues(drafted({ docs: [] }), now("WT-14", over))).toEqual(["WT-14"]);
  });

  it("counts the root when it is archived or trashed", () => {
    expect(changedIssues(drafted({ docs: [] }), now("WT-12", { archived: true, updatedAt: read }))).toEqual(["WT-12"]);
  });

  // Linear leaves an archived or trashed sub-issue out of the children of the epic.
  it("counts WT-14 when it is archived or trashed", () => {
    expect(changedIssues(drafted({ docs: [] }), epic().filter((i) => i.key !== "WT-14"))).toEqual(["WT-14"]);
  });

  it("counts a child that left the epic as a change", () => {
    expect(changedIssues(drafted(), epic().slice(0, 2))).toEqual(["WT-14"]);
  });

  it("counts a child that came into the epic, but not the child that the publish created", () => {
    const d = drafted();
    d.docs[2] = { ...d.docs[2]!, linearKey: "WT-200" };
    const epicNow = [...epic(), issue({ key: "WT-200", updatedAt: later }), issue({ key: "WT-15", updatedAt: read })];
    expect(changedIssues(d, epicNow)).toEqual(["WT-15"]);
  });

  it("counts the issue of a new- doc that is no longer a child of the epic, but not when the doc is published", () => {
    const d = drafted();
    d.docs[2] = { ...d.docs[2]!, linearKey: "WT-200" };
    expect(changedIssues(d, epic())).toEqual(["WT-200"]);
    d.docs[2] = { ...d.docs[2]!, writtenAt: later, relatedAt: later, publishedAt: later };
    expect(changedIssues(d, epic())).toEqual([]);
  });

  describe("a member whose doc has a write or a publish", () => {
    const written = textHash({ title: epic()[0]!.title, description: spec });
    // The draft after a write of WT-12 and a move of WT-13. hash: the hash that the write of WT-12 gave.
    const d = (hash: string | null = written) =>
      drafted({
        members: epic().map((i) => (i.key === "WT-12" ? { ...epicMember(i), textHash: hash ?? textHash(i) } : epicMember(i))),
        docs: [
          draftDoc({ ref: "WT-12", markdown: spec, writtenAt: later }),
          draftDoc({ ref: "WT-13", action: "cancel", markdown: "", publishedAt: later }),
        ],
      });

    it("does not count a member with the text of the write, also with a new relation or status", () => {
      expect(changedIssues(d(), now("WT-12", { description: spec }))).toEqual([]);
      expect(changedIssues(d(), now("WT-12", { description: spec, status: "Todo" }))).toEqual([]);
    });

    it.each([
      ["title", { description: spec, title: "Edited in Linear" }],
      ["description", { description: "Edited in Linear." }],
    ])("counts a member whose %s someone edited after the write", (_name, over) => {
      expect(changedIssues(d(), now("WT-12", over))).toEqual(["WT-12"]);
    });

    // The write gave no hash: the member keeps the hash of the read, and the text of the write differs from it.
    it("counts a member whose write gave no hash", () => {
      expect(changedIssues(d(null), now("WT-12", { description: spec }))).toEqual(["WT-12"]);
    });

    it("does not count a cancel doc with a publish whose issue is Canceled with the same text", () => {
      expect(changedIssues(d(), now("WT-13", { status: "Canceled" }).map((i) => (i.key === "WT-12" ? { ...i, description: spec } : i)))).toEqual([]);
    });

    it("does not check a member with no hash", () => {
      const old = d();
      old.members = old.members.map((m) => ({ ...m, textHash: null }));
      const epicNow = now("WT-12", { title: "Written by the publish" }).map((i) =>
        i.key === "WT-13" ? { ...i, status: "Canceled", description: "", updatedAt: later } : i,
      );
      expect(changedIssues(old, epicNow)).toEqual([]);
    });
  });

  it("counts a member with no hash whose updatedAt moved, and takes the later of the member and the doc", () => {
    const d = drafted({
      members: [
        { key: "WT-12", updatedAt: later, textHash: null },
        { key: "WT-13", updatedAt: read, textHash: null },
        { key: "WT-14", updatedAt: read, textHash: null },
      ],
      docs: [draftDoc({ ref: "WT-12", linearUpdatedAt: read }), draftDoc({ ref: "WT-14", linearUpdatedAt: later })],
    });
    expect(changedIssues(d, now("WT-12"))).toEqual([]);
    // The doc of WT-14 is later than its member.
    expect(changedIssues(d, now("WT-14"))).toEqual([]);
    expect(changedIssues(d, epic())).toEqual([]);
    expect(changedIssues(d, now("WT-13"))).toEqual(["WT-13"]);
  });
});

describe("publishId", () => {
  it("gives the same UUID v4 for the same doc of the root", () => {
    const id = publishId("WT-12", "new-a");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(publishId("WT-12", "new-a")).toBe(id);
    expect(publishId("WT-12", "new-b")).not.toBe(id);
    expect(publishId("WT-11", "new-a")).not.toBe(id);
  });
});

// WT-72: with dev_after_scoping auto, the end of the publish queues a dev run for each published issue in Todo.
describe("dev runs after a publish", () => {
  const auto = (start?: ScopingDraft, settings: RunnerDeps["settings"] = fixedSettings("WT", { devAfterScoping: "auto" })) => {
    const t = setup(start, {}, { settings });
    t.fake.runs.get.mockResolvedValue(run({ kind: "scoping", status: "waiting", watchId: "w-scope", sdkSessionId: "sdk-1" }));
    t.fake.runs.create.mockImplementation(async (input) =>
      run({ id: `run-${input.watchId}`, watchId: input.watchId, kind: "dev", status: "queued" }),
    );
    return t;
  };
  // Only the root has a doc: a single issue.
  const single = () => draft({ members: epic().map(epicMember), docs: [draftDoc({ ref: "WT-12", markdown: spec })] });
  // new-a is blocked by new-b, WT-13 is canceled, and WT-14 is In Progress in Linear.
  const epicDraft = () =>
    draft({
      members: epic().map(epicMember),
      docs: [
        draftDoc({ ref: "WT-12", markdown: spec }),
        draftDoc({ ref: "new-a", action: "create", title: "A", markdown: spec, blockedBy: ["new-b"], linearUpdatedAt: null }),
        draftDoc({ ref: "new-b", action: "create", title: "B", markdown: spec, linearUpdatedAt: null }),
        draftDoc({ ref: "WT-13", action: "cancel", title: "Old", markdown: "", linearUpdatedAt: read }),
        draftDoc({ ref: "WT-14", markdown: spec }),
      ],
    });
  const devRuns = (fake: ReturnType<typeof setup>["fake"]) => [
    ...fake.runs.create.mock.calls.map(([input]) => input),
    ...fake.watches.create.mock.calls.map(([input]) => input),
  ];

  // WT-1178: a split too. Its children wait in Todo, and neither a child nor the root gets a dev run or a new watch.
  it.each([
    ["a single issue", single],
    ["a split", epicDraft],
  ])("queues no dev run with dev_after_scoping manual, the default: %s", async (_name, start) => {
    const { fake, state, publish } = setup(start());
    await publish();
    expect(state.draft.completedAt).not.toBeNull();
    expect(devRuns(fake)).toEqual([]);
  });

  // ADR 0036: the publish reads dev_after_scoping of the store when it ends the run, with no restart.
  it("uses a new dev_after_scoping of the store at the next publish", async () => {
    for (const [from, to, runs] of [["manual", "auto", 1], ["auto", "manual", 0]] as const) {
      const store = await storeSettings({ devAfterScoping: from });
      const { fake, publish } = auto(single(), store.settings);
      await store.write({ devAfterScoping: to });
      await publish();
      expect(fake.runs.create.mock.calls, `${from} to ${to}`).toHaveLength(runs);
      expect(store.lines).toEqual(["settings: store v2, 1 value changed", `settings: dev_after_scoping: ${to} (store v2)`]);
    }
  });

  it("queues a dev run of a single issue in Todo in the watch of the scoping run, after a sync of the moved issue", async () => {
    const { fake, linear, logs, publish } = auto(single());
    await publish();
    expect(fake.runs.create.mock.calls).toEqual([[{ watchId: "w-scope", kind: "dev" }]]);
    expect(fake.watches.create).not.toHaveBeenCalled();
    expect(fake.runs.get).toHaveBeenCalledWith("run1");
    // The API gates a dev run on its copy of the issue: the sync comes first.
    expect(linear.listIssues.mock.invocationCallOrder[0]!).toBeLessThan(fake.runs.create.mock.invocationCallOrder[0]!);
    expect(fake.issues.synced.mock.invocationCallOrder[0]!).toBeLessThan(fake.runs.create.mock.invocationCallOrder[0]!);
    expect(logs).toContain("run run-w-scope: queued a dev run of WT-12 after the publish of WT-12");
  });

  it("queues a dev run for each child in Todo of an epic in blockedBy order, in its open watch or a new watch, and none for the root", async () => {
    const { fake, issues, logs, publish } = auto(epicDraft());
    issues.set("WT-14", { ...issues.get("WT-14")!, status: "In Progress" });
    // new-b is WT-201 and has an open watch. new-a is WT-200 and has only a done watch.
    fake.watches.list.mockImplementation(async (params) => {
      const w = { team: "WT", createdAt: later, prUrl: null, prOpenedAt: null, prMergedAt: null, mergeDoneAt: null, mergeVerdict: null, startedBy: null, startedVia: null, fullHandoff: false, testPr: false };
      if (params?.issue === "WT-201") return [{ ...w, id: "w-open", issue: "WT-201", doneAt: null }];
      if (params?.issue === "WT-200") return [{ ...w, id: "w-old", issue: "WT-200", doneAt: later }];
      return [];
    });
    await publish();
    // The blocker WT-201 first, then WT-200. WT-14 kept In Progress, WT-13 is a cancel, and the root has children.
    expect(devRuns(fake)).toEqual([
      { watchId: "w-open", kind: "dev" },
      { issue: "WT-200", kind: "dev", startedBy: "watchtower" },
    ]);
    expect(fake.runs.create.mock.invocationCallOrder[0]!).toBeLessThan(fake.watches.create.mock.invocationCallOrder[0]!);
    expect(fake.watches.list.mock.calls.map(([p]) => p)).toEqual([{ issue: "WT-201" }, { issue: "WT-200" }]);
    expect(logs).toContain("queue no dev run of WT-14 after the publish of WT-12: it is In Progress");
    expect(logs).toContain("run run-WT-200: queued a dev run of WT-200 after the publish of WT-12");
  });

  it("queues no dev run of a published issue that the publish kept In Progress", async () => {
    const { fake, issues, publish } = auto(single());
    issues.set("WT-12", { ...issues.get("WT-12")!, status: "In Progress" });
    await publish();
    expect(devRuns(fake)).toEqual([]);
  });

  it("skips an issue with an active run (409), and any other failed queue, with one log line: the publish stays done", async () => {
    const { fake, state, logs, publish } = auto(epicDraft());
    fake.runs.create.mockRejectedValueOnce(new ApiRequestError(409, { error: "issue WT-201 has an active run" }));
    fake.watches.list.mockImplementation(async (params) =>
      params?.issue === "WT-201"
        ? [{ id: "w-open", issue: "WT-201", team: "WT", createdAt: later, doneAt: null, prUrl: null, prOpenedAt: null, prMergedAt: null, mergeDoneAt: null, mergeVerdict: null, startedBy: null, startedVia: null, fullHandoff: false, testPr: false }]
        : [],
    );
    fake.watches.create.mockRejectedValueOnce(new Error("HTTP 503"));
    await publish();
    expect(state.draft.completedAt).not.toBeNull();
    expect(state.pending).toEqual([]);
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", error: null });
    expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: "failed" }));
    expect(fake.drafts.failPublish).not.toHaveBeenCalled();
    // WT-14 is in Todo here. The order is WT-201, WT-14, then WT-200: WT-200 gets its run after the two failed queues.
    expect(logs.filter((l) => l.startsWith("queue a dev run of"))).toEqual([
      "queue a dev run of WT-201 after the publish of WT-12: issue WT-201 has an active run",
      "queue a dev run of WT-14 after the publish of WT-12: HTTP 503",
    ]);
    expect(fake.watches.create.mock.calls.map(([input]) => input.issue)).toEqual(["WT-14", "WT-200"]);
    // The runner starts the watch, so its startedBy is watchtower.
    expect(fake.watches.create.mock.calls.map(([input]) => input.startedBy)).toEqual(["watchtower", "watchtower"]);
    expect(logs).toContain("run run-WT-200: queued a dev run of WT-200 after the publish of WT-12");
  });

  it("queues the dev runs once on a retry of the publish after a failed ack", async () => {
    const { fake, state, click, publish } = auto(single());
    fake.drafts.published.mockRejectedValueOnce(new Error("HTTP 503"));
    await publish();
    // The ack failed before the API completed the draft: a failed publish, and no dev run.
    expect(fake.drafts.failPublish).toHaveBeenCalled();
    expect(fake.runs.create).not.toHaveBeenCalled();
    click("w2");
    await publish();
    expect(state.draft.completedAt).not.toBeNull();
    expect(fake.runs.create).toHaveBeenCalledTimes(1);
  });

  it("queues the dev runs when the API completed the publish and the ack response was lost", async () => {
    const { fake, state, logs, publish } = auto(single());
    const write = fake.drafts.published.getMockImplementation()!;
    fake.drafts.published.mockImplementationOnce(async (root, input) => {
      await write(root, input);
      throw new Error("socket hang up");
    });
    await publish();
    expect(state.draft.completedAt).not.toBeNull();
    // The API acked the wakeup: a failure of the publish gets 409, so the runner does not send it.
    expect(fake.drafts.failPublish).not.toHaveBeenCalled();
    expect(state.draft.publishFailure).toBeNull();
    expect(fake.runs.create.mock.calls).toEqual([[{ watchId: "w-scope", kind: "dev" }]]);
    expect(logs).toContain("publish WT-12: the API completed the draft, so the publish is done");
    expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: "waiting" }));
  });

  it("orders the dev runs by the blockers in Linear also when the draft has no blockedBy", async () => {
    const { fake, linear, publish } = auto(
      draft({
        members: epic().map(epicMember),
        docs: [draftDoc({ ref: "WT-12", markdown: spec }), draftDoc({ ref: "WT-13", markdown: spec }), draftDoc({ ref: "WT-14", markdown: spec })],
      }),
    );
    linear.blockers.mockImplementation(async (key) => (key === "WT-13" ? [{ key: "WT-14", status: "Todo", closedAt: null }] : []));
    await publish();
    expect(fake.watches.create.mock.calls.map(([input]) => input.issue)).toEqual(["WT-14", "WT-13"]);
  });

  it("queues no dev run when the read of the blockers in Linear fails, with one log line: the publish stays done", async () => {
    const { fake, linear, state, logs, publish } = auto(
      draft({
        members: epic().map(epicMember),
        docs: [draftDoc({ ref: "WT-12", markdown: spec }), draftDoc({ ref: "WT-13", markdown: spec }), draftDoc({ ref: "WT-14", markdown: spec })],
      }),
    );
    linear.blockers.mockImplementation(async (key) => {
      if (key === "WT-13") throw new Error("HTTP 503");
      return [];
    });
    await publish();
    expect(state.draft.completedAt).not.toBeNull();
    expect(devRuns(fake)).toEqual([]);
    expect(logs.filter((l) => l.startsWith("queue "))).toEqual(["queue the dev runs after the publish of WT-12: HTTP 503"]);
  });

  it("queues no dev run when the sync after the publish fails, with one log line", async () => {
    const { fake, linear, state, logs, publish } = auto(single());
    linear.listIssues.mockRejectedValue(new Error("HTTP 503"));
    await publish();
    expect(state.draft.completedAt).not.toBeNull();
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(fake.watches.create).not.toHaveBeenCalled();
    expect(logs.filter((l) => l.startsWith("queue "))).toEqual([
      "queue no dev run after the publish of WT-12: the sync failed or the check of the Linear team skipped it. Start the dev runs by hand.",
    ]);
  });

  it("queues no dev run when the check of the Linear team skips the sync after the publish, with one log line (WT-1073)", async () => {
    const { fake, linear, state, logs, publish } = auto(single());
    linear.readTeam.mockResolvedValue(false);
    await publish();
    expect(state.draft.completedAt).not.toBeNull();
    expect(linear.listIssues).not.toHaveBeenCalled();
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(fake.watches.create).not.toHaveBeenCalled();
    expect(logs.filter((l) => l.startsWith("queue "))).toEqual([
      "queue no dev run after the publish of WT-12: the sync failed or the check of the Linear team skipped it. Start the dev runs by hand.",
    ]);
  });

  it("queues no dev run when the read of the epic fails after the publish, with one log line: the publish stays done", async () => {
    const { fake, linear, state, logs, publish } = auto(epicDraft());
    const children = linear.children.getMockImplementation()!;
    // The publish reads the epic once. The read after the sync fails.
    linear.children.mockImplementationOnce(children).mockRejectedValueOnce(new Error("HTTP 503"));
    await publish();
    expect(state.draft.completedAt).not.toBeNull();
    expect(devRuns(fake)).toEqual([]);
    expect(logs.filter((l) => l.startsWith("queue "))).toEqual(["queue the dev runs after the publish of WT-12: HTTP 503"]);
  });

  it("queues no dev run of a published issue that is not in the epic, with one log line", async () => {
    const { fake, linear, logs, publish } = auto(
      draft({
        members: epic().map(epicMember),
        docs: [draftDoc({ ref: "WT-12", markdown: spec }), draftDoc({ ref: "WT-13", markdown: spec }), draftDoc({ ref: "WT-14", markdown: spec })],
      }),
    );
    const children = linear.children.getMockImplementation()!;
    // After the check of the publish, WT-14 leaves the epic.
    linear.children
      .mockImplementationOnce(children)
      .mockImplementationOnce(async (key) => (await children(key)).filter((i) => i.key !== "WT-14"));
    await publish();
    expect(fake.watches.create.mock.calls.map(([input]) => input.issue)).toEqual(["WT-13"]);
    expect(logs.filter((l) => l.includes("WT-14 after the publish"))).toEqual([
      "queue no dev run of WT-14 after the publish of WT-12: it is not in the epic",
    ]);
  });

  it("queues no dev run when the publish fails", async () => {
    const { fake, linear, state, publish } = auto(epicDraft());
    linear.setStatus.mockRejectedValueOnce(new Error("HTTP 503"));
    await publish();
    expect(state.draft.publishFailure?.step).toBe("move");
    expect(devRuns(fake)).toEqual([]);
  });
});

describe("publishedIssues", () => {
  const doc = (ref: string, over: Partial<DraftDoc> = {}) => draftDoc({ ref, ...over });

  it("gives the root alone when no child is published, and nothing when the root is not published either", () => {
    expect(publishedIssues(draft({ docs: [doc("WT-12")] }))).toEqual(["WT-12"]);
    expect(publishedIssues(draft({ docs: [doc("WT-12"), doc("WT-13", { action: "cancel" })] }))).toEqual(["WT-12"]);
    expect(publishedIssues(draft({ docs: [doc("WT-13", { action: "cancel" })] }))).toEqual([]);
  });

  it("gives the children with a blocker before the issues that it blocks, by the key that the publish made", () => {
    const docs = [
      doc("WT-12"),
      doc("WT-13", { blockedBy: ["new-a"] }),
      doc("new-a", { action: "create", linearKey: "WT-200", blockedBy: ["WT-14"] }),
      doc("WT-14"),
      // A blocker out of the draft does not order the docs.
      doc("WT-15", { blockedBy: ["WT-99"] }),
    ];
    expect(publishedIssues(draft({ docs }))).toEqual(["WT-14", "WT-15", "WT-200", "WT-13"]);
  });

  it("orders the children also by the blockers in Linear, and skips a blocker that is not published", () => {
    const docs = [doc("WT-12"), doc("WT-13"), doc("new-a", { action: "create", linearKey: "WT-200" }), doc("WT-14")];
    const blockers = new Map([
      ["WT-13", ["WT-200"]],
      ["WT-200", ["WT-14", "WT-99"]],
    ]);
    expect(publishedIssues(draft({ docs }), blockers)).toEqual(["WT-14", "WT-200", "WT-13"]);
  });

  it("keeps the order of the docs in a cycle of blockedBy", () => {
    const docs = [doc("WT-13", { blockedBy: ["WT-14"] }), doc("WT-14", { blockedBy: ["WT-13"] }), doc("WT-15")];
    expect(publishedIssues(draft({ docs }))).toEqual(["WT-15", "WT-13", "WT-14"]);
  });

  it("puts an issue that a cycle blocks after the cycle, and starts the cycle with its first doc", () => {
    // The first doc is blocked by the third. The second and the third block each other.
    const docs = [
      doc("WT-16", { blockedBy: ["WT-14"] }),
      doc("WT-13", { blockedBy: ["WT-14"] }),
      doc("WT-14", { blockedBy: ["WT-13"] }),
    ];
    expect(publishedIssues(draft({ docs }))).toEqual(["WT-13", "WT-14", "WT-16"]);
  });
});
