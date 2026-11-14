import { describe, expect, it } from "vitest";
import { type Client, EXTRACTION_QUESTION, type ExtractionAction } from "@watchtower/contract";
import { fixHereMessage, parseExtractionAuto } from "../src/routes/extractions.ts";
import { agentRun, issueInput, setup } from "./helpers.ts";

const MODEL = "jev-latest@1.14.0";
const extraction = { title: "Retry the Linear sync", body: "It stops after one error.", team: "WT" } as const;

// Probabilities with the answer action at 0.92. null: no action has 0.9 or more.
function probabilities(answer: ExtractionAction | null): Record<ExtractionAction, number> {
  if (answer === null) return { file: 0.5, drop: 0.2, fix: 0.1, scope: 0.1, dev: 0.1 };
  return { file: 0.02, drop: 0.02, fix: 0.02, scope: 0.02, dev: 0.02, [answer]: 0.92 };
}

// A watch on WT-1 with a running run, and an unfiled extraction of it. worktree: the worktree of the run, so that
// Fix here is available.
async function recorded({ auto = true, worktree = "/wt/WT-1" }: { auto?: boolean; worktree?: string | null } = {}) {
  const t = await setup({ extractionAuto: auto });
  await t.client.issues.upsert([issueInput({ key: "WT-1", title: "Sync the issues", description: "Keep a copy." })]);
  const run = await agentRun(t.client, "WT-1");
  if (worktree) await t.client.runs.update(run.id, { worktree });
  const e = await t.client.extractions.record({ runId: run.id, ...extraction });
  return { ...t, run, e };
}

const hint = (client: Client, id: string, answer: ExtractionAction | null, question = EXTRACTION_QUESTION) =>
  client.extractions.addHint(id, { question, model: MODEL, probabilities: probabilities(answer) });

const userMessages = async (client: Client, watchId: string) =>
  (await client.watches.messages(watchId)).filter((m) => m.author === "user");

describe("the action of the Jev hint (WATCHTOWER_EXTRACTION_AUTO)", () => {
  it("takes no action when the setting is off: the hint is advice only", async () => {
    const { client, run, e } = await recorded({ auto: false });
    expect((await hint(client, e.id, "drop")).answer).toBe("drop");
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", filing: false, decidedBy: null });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
    expect(await userMessages(client, run.watchId!)).toEqual([]);
  });

  it("files on the answer file, with no change to the title, the body or the team", async () => {
    const { client, run, e } = await recorded();
    await hint(client, e.id, "file");
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", filing: true, ...extraction, decidedBy: "jev" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ reason: "file-extraction", runId: run.id, refId: e.id, then: null }),
    ]);
  });

  it("drops on the answer drop", async () => {
    const { client, e } = await recorded();
    await hint(client, e.id, "drop");
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "dropped", decidedBy: "jev" });
  });

  it("fixes here on the answer fix, with the user message of Fix here", async () => {
    const { client, run, e } = await recorded();
    await hint(client, e.id, "fix");
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixing", decidedBy: "jev" });
    expect(await userMessages(client, run.watchId!)).toEqual([expect.objectContaining({ text: fixHereMessage(e), runId: null })]);
  });

  it("fixes here on the answer fix when the latest run is a queued handoff with no worktree yet", async () => {
    const { client, run, e } = await recorded();
    await client.runs.update(run.id, { sdkSessionId: "sdk-1" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.startRun(run.watchId!, { kind: "handoff", prompt: "" });
    await hint(client, e.id, "fix");
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixing", decidedBy: "jev" });
    expect(await userMessages(client, run.watchId!)).toEqual([expect.objectContaining({ text: fixHereMessage(e), runId: null })]);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("takes no action on the answer fix when the latest run is a queued scoping run, which gets no worktree", async () => {
    const { client, run, e } = await recorded();
    await client.runs.update(run.id, { sdkSessionId: "sdk-1" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.startRun(run.watchId!, { kind: "scoping", prompt: "Scope more." });
    await hint(client, e.id, "fix");
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", decidedBy: null });
    expect(await userMessages(client, run.watchId!)).toEqual([]);
  });

  it("takes no action on the answer fix when Fix here is not available", async () => {
    const { client, run, e } = await recorded({ worktree: null });
    await hint(client, e.id, "fix");
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", filing: false, decidedBy: null });
    expect(await userMessages(client, run.watchId!)).toEqual([]);
  });

  // A fix after the merge of the PR goes to a merged branch (ADR 0016).
  it("takes no action on the answer fix after the merge of the PR of the watch", async () => {
    const { client, run, e } = await recorded();
    const pr = "https://github.com/buzdyk/watchtower/pull/9";
    await client.watches.setPr(run.watchId!, { prUrl: pr });
    await client.watches.merged(run.watchId!, { prUrl: pr, mergedAt: "2026-10-28T09:00:00.000Z" });
    await hint(client, e.id, "fix");
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", filing: false, decidedBy: null });
    expect(await userMessages(client, run.watchId!)).toEqual([]);
  });

  it("takes no action on the answer scope or dev, or with no answer", async () => {
    const { client, run } = await recorded();
    for (const answer of ["scope", "dev", null] as const) {
      const e = await client.extractions.record({ runId: run.id, ...extraction });
      expect((await hint(client, e.id, answer)).answer).toBe(answer);
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", filing: false, decidedBy: null });
    }
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("takes no action on a hint for another question", async () => {
    const { client, e } = await recorded();
    await hint(client, e.id, "drop", "extraction@v2");
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", decidedBy: null });
  });

  it("returns 409 for a hint on an extraction that Jev dropped, and takes no action", async () => {
    const { client, call, e } = await recorded();
    await hint(client, e.id, "drop");
    const input = { question: EXTRACTION_QUESTION, model: MODEL, probabilities: probabilities("file") };
    expect((await call("POST", `/extractions/${e.id}/hints`, input)).status).toBe(409);
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "dropped", filing: false, decidedBy: "jev" });
  });

  // After a failed filing the user decides (ADR 0016), so a hint after it takes no action.
  it("takes no action on an extraction with the error of a failed filing", async () => {
    const { client, run } = await recorded();
    for (const answer of ["drop", "file", "fix"] as const) {
      const e = await client.extractions.record({ runId: run.id, ...extraction });
      await client.extractions.file(e.id);
      const wakeup = (await client.wakeups.pending({ team: "WT" })).find((w) => w.refId === e.id)!;
      await client.extractions.fail(e.id, { wakeupId: wakeup.id, error: "Linear is down." });
      await hint(client, e.id, answer);
      expect(await client.extractions.get(e.id)).toMatchObject({
        status: "unfiled",
        filing: false,
        error: "Linear is down.",
        decidedBy: null,
      });
    }
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
    expect(await userMessages(client, run.watchId!)).toEqual([]);
  });
});

describe("the decider of an extraction", () => {
  it("is the user after File, Drop or Fix here of the user", async () => {
    const { client, run, e } = await recorded({ auto: false });
    expect(e.decidedBy).toBeNull();
    expect(await client.extractions.file(e.id)).toMatchObject({ filing: true, decidedBy: "user" });
    const dropped = await client.extractions.record({ runId: run.id, ...extraction });
    expect(await client.extractions.drop(dropped.id)).toMatchObject({ status: "dropped", decidedBy: "user" });
    const fixing = await client.extractions.record({ runId: run.id, ...extraction });
    expect(await client.extractions.fixHere(fixing.id)).toMatchObject({ status: "fixing", decidedBy: "user" });
  });

  it("is the user after File on a dropped extraction: the filing starts, as for an unfiled one", async () => {
    const { client, run, e } = await recorded();
    await hint(client, e.id, "drop");
    const filed = await client.extractions.file(e.id, { title: "Retry the sync", then: "scope" });
    expect(filed).toMatchObject({ status: "unfiled", filing: true, title: "Retry the sync", error: null, decidedBy: "user" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ reason: "file-extraction", runId: run.id, refId: e.id, then: "scope" }),
    ]);
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toMatchObject({ status: "filed", decidedBy: "user" });
  });

  it("is null after Back to unfiled on a fixing extraction, and after a failed filing", async () => {
    const { client, e } = await recorded();
    await hint(client, e.id, "fix");
    expect(await client.extractions.unfix(e.id)).toMatchObject({ status: "unfiled", decidedBy: null });
    await client.extractions.file(e.id);
    const wakeup = (await client.wakeups.pending({ team: "WT" })).find((w) => w.refId === e.id)!;
    expect(await client.extractions.fail(e.id, { wakeupId: wakeup.id, error: "Linear is down." })).toMatchObject({
      status: "unfiled",
      filing: false,
      decidedBy: null,
    });
  });

  it("returns 409 for File on a filed, fixing or fixed extraction, as before", async () => {
    const { client, call, run, e } = await recorded();
    await client.extractions.file(e.id);
    await client.extractions.link(e.id, { issue: "WT-200" });
    const fixing = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.fixHere(fixing.id);
    const fixed = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.fixHere(fixed.id);
    await client.extractions.fixed(fixed.id, { runId: run.id, sha: "a".repeat(40) });
    for (const [id, status] of [
      [e.id, "filed"],
      [fixing.id, "fixing"],
      [fixed.id, "fixed"],
    ] as const) {
      expect(await call("POST", `/extractions/${id}/file`, {})).toEqual({ status: 409, body: { error: `extraction is already ${status}` } });
    }
  });

  it("returns 409 for File on a dropped extraction while it files, and Drop on a dropped one", async () => {
    const { client, call, e } = await recorded();
    await client.extractions.drop(e.id);
    expect(await call("POST", `/extractions/${e.id}/drop`)).toEqual({ status: 409, body: { error: "extraction is already dropped" } });
    await client.extractions.file(e.id);
    expect(await call("POST", `/extractions/${e.id}/file`, {})).toEqual({ status: 409, body: { error: "extraction is already being filed" } });
  });

  // The runner files the leftover extractions after the merge (ADR 0016). A drop by Jev or the user since
  // its list stays, and the filing is of "watchtower", not of the user.
  it("returns 409 for the leftover filing of a dropped extraction, and keeps the drop", async () => {
    const { client, call, run, e } = await recorded();
    await hint(client, e.id, "drop");
    const byUser = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.drop(byUser.id);
    const body = "Filed by Watch Tower when https://github.com/o/r/pull/1 merged.";
    for (const [id, decidedBy] of [
      [e.id, "jev"],
      [byUser.id, "user"],
    ] as const) {
      expect(await call("POST", `/extractions/${id}/file`, { body, leftover: true })).toEqual({
        status: 409,
        body: { error: "extraction is already dropped" },
      });
      expect(await client.extractions.get(id)).toMatchObject({ status: "dropped", filing: false, body: extraction.body, decidedBy });
    }
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("is watchtower after the leftover filing of an unfiled extraction, also after the link", async () => {
    const { client, call, run, e } = await recorded({ auto: false });
    const body = "Filed by Watch Tower when https://github.com/o/r/pull/1 merged.";
    expect(await client.extractions.file(e.id, { body, leftover: true })).toMatchObject({
      status: "unfiled",
      filing: true,
      body,
      decidedBy: "watchtower",
    });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ reason: "file-extraction", runId: run.id, refId: e.id, then: null }),
    ]);
    expect(await call("POST", `/extractions/${e.id}/file`, { body, leftover: true })).toEqual({
      status: 409,
      body: { error: "extraction is already being filed" },
    });
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toMatchObject({ status: "filed", decidedBy: "watchtower" });
  });
});

// A typo in the setting stops the start, so the API does not run with auto off and no message.
describe("parseExtractionAuto", () => {
  it("is off when the value is not set, empty or 0, and on for 1", () => {
    expect(parseExtractionAuto(undefined)).toBe(false);
    expect(parseExtractionAuto("")).toBe(false);
    expect(parseExtractionAuto("0")).toBe(false);
    expect(parseExtractionAuto("1")).toBe(true);
  });

  it("throws for each other value", () => {
    for (const value of ["true", "yes", " 1", "2", "on"]) {
      expect(() => parseExtractionAuto(value)).toThrow(`WATCHTOWER_EXTRACTION_AUTO must be 1 or 0, not "${value}".`);
    }
  });
});
