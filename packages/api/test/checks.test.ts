import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { Check, type Client } from "@watchtower/contract";
import { runs } from "../src/db/schema.ts";
import { selectRuns, toRuns, withStack } from "../src/store/runs.ts";
import { agentRun, setup, startRun } from "./helpers.ts";

const SHA = "a".repeat(40);
const PR = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;
const pr = (n: number) => ({ number: n, title: `PR ${n}`, url: PR(n) });
const check = { title: "The Asks page lists the asks", body: "GET /asks gives 200 with a list. It passed when the list parses." } as const;

// A running run on the issue, in a watch with the PR of this number. url: the PR, by default in the repo of Watch Tower.
async function runWithPr(client: Client, issue: string, n: number, url = PR(n)) {
  const run = await agentRun(client, issue);
  await client.watches.setPr(run.watchId!, { prUrl: url });
  return run;
}

// The runner saw the merge of the PR of the watch of the run at this time. The running run keeps the watch open.
async function merge(client: Client, run: { watchId: string | null }, mergedAt = new Date().toISOString()) {
  const { prUrl } = await client.watches.get(run.watchId!);
  const result = await client.watches.merged(run.watchId!, { prUrl: prUrl!, mergedAt });
  expect(result.watch).toMatchObject({ prMergedAt: mergedAt, doneAt: null });
}

const checkRuns = async (client: Client) => (await client.runs.list()).filter((r) => r.kind === "check");

// A release that the supervisor ends with the status and these PRs. The ops run ends too.
async function release(client: Client, status: "done" | "failed", prs: number[], team = "WT") {
  const { run } = await client.ops.start({ action: "release", team });
  await client.runs.claim({ kind: "ops", team });
  const ended = await client.releases.finish(run.id, { status, sha: SHA, failedStep: status === "failed" ? "make up" : null, prs: prs.map(pr) });
  await client.runs.update(run.id, { status });
  return ended;
}

// The check run of the checks: claimed by the runner and running.
async function claimCheckRun(client: Client, team = "WT") {
  const run = (await client.runs.claim({ team }))!;
  expect(run.kind).toBe("check");
  return run;
}

// A check of a watch with PR 7, a done release with PR 7, and its running check run.
async function running() {
  const t = await setup();
  const source = await runWithPr(t.client, "WT-1", 7);
  const recorded = await t.client.checks.record({ runId: source.id, ...check });
  const rel = await release(t.client, "done", [7]);
  const checkRun = await claimCheckRun(t.client);
  return { ...t, source, recorded, release: rel, checkRun };
}

describe("release checks", () => {
  it("record_check makes a waiting check on the watch of the run, with no ask, and the run goes on", async () => {
    const { call, client } = await setup();
    const run = await runWithPr(client, "WT-1", 7);
    const res = await call("POST", "/checks", { runId: run.id, ...check, toolCallId: "toolu_1" });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: expect.any(String),
      watchId: run.watchId,
      runId: run.id,
      ...check,
      status: "waiting",
      releaseId: null,
      checkRunId: null,
      resultBody: null,
      extractionId: null,
      askId: null,
      createdAt: expect.any(String),
      doneAt: null,
    });
    expect(Check.parse(res.body)).toEqual(res.body);
    expect(res.body).not.toHaveProperty("toolCallId");
    expect(await client.asks.list()).toEqual([]);
    expect((await client.runs.get(run.id)).status).toBe("running");
    expect(await client.watches.checks(run.watchId!)).toEqual([res.body]);
    // The same tool call again gets the stored row.
    expect(await call("POST", "/checks", { runId: run.id, ...check, title: "Other", toolCallId: "toolu_1" })).toEqual({ status: 200, body: res.body });
    expect(await client.watches.checks(run.watchId!)).toHaveLength(1);
  });

  it("refuses a check of a chat, an ops or a check run, of a done watch, and an empty check", async () => {
    const { call, client } = await setup();
    const chat = await agentRun(client, null);
    const noCheck = "a chat run makes no check";
    expect(await call("POST", "/checks", { runId: chat.id, ...check })).toEqual({ status: 400, body: { error: noCheck, issues: [{ path: "runId", message: noCheck }] } });
    const { run: ops } = await client.ops.start({ action: "pull", team: "WT" });
    expect(await call("POST", "/checks", { runId: ops.id, ...check })).toEqual({ status: 409, body: { error: "an ops run records no check" } });
    const run = await runWithPr(client, "WT-1", 7);
    expect((await call("POST", "/checks", { runId: run.id, title: check.title, body: " " })).status).toBe(400);
    expect((await call("POST", "/checks", { runId: run.id, title: "", body: check.body })).status).toBe(400);
    expect(await call("POST", "/checks", { runId: "missing", ...check })).toEqual({ status: 404, body: { error: "run not found" } });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(run.watchId!);
    expect(await call("POST", "/checks", { runId: run.id, ...check })).toEqual({ status: 409, body: { error: "the watch is done" } });
    // A check run records no check.
    await client.runs.update(ops.id, { status: "done" });
    const source = await runWithPr(client, "WT-2", 8);
    await client.checks.record({ runId: source.id, ...check });
    await release(client, "done", [8]);
    const checkRun = await claimCheckRun(client);
    expect(await call("POST", "/checks", { runId: checkRun.id, ...check })).toEqual({ status: 409, body: { error: "a check run records no check" } });
  });

  it("a live release with the PR of waiting checks makes them running, with one watch without an issue and one check run", async () => {
    const { client } = await setup();
    const one = await runWithPr(client, "WT-1", 7);
    const two = await runWithPr(client, "WT-2", 8);
    const a = await client.checks.record({ runId: one.id, ...check });
    const b = await client.checks.record({ runId: one.id, ...check, title: "Second" });
    const c = await client.checks.record({ runId: two.id, ...check, title: "Third" });
    const watchesBefore = (await client.watches.list()).length;
    const rel = await release(client, "done", [7, 8]);
    const watches = await client.watches.list();
    // The release watch and the check watch.
    expect(watches).toHaveLength(watchesBefore + 2);
    const checkRuns = (await client.runs.list()).filter((r) => r.kind === "check");
    expect(checkRuns).toHaveLength(1);
    const checkRun = checkRuns[0]!;
    expect(checkRun).toMatchObject({ status: "queued", issue: null, prompt: "" });
    expect(checkRun.statusAt).toBe(checkRun.createdAt);
    expect(await client.watches.get(checkRun.watchId!)).toMatchObject({ issue: null, team: "WT" });
    const list = await client.watches.checks(checkRun.watchId!);
    expect(list.map((x) => x.id)).toEqual([a.id, b.id, c.id]);
    for (const x of list) expect(x).toMatchObject({ status: "running", releaseId: rel.id, checkRunId: checkRun.id });
    // The watch of a check also lists it.
    expect((await client.watches.checks(one.watchId!)).map((x) => x.status)).toEqual(["running", "running"]);
  });

  it("a live release of a team starts only the waiting checks of the watches of the team, with a check watch and run of the team", async () => {
    const { client } = await setup();
    await client.runner.report({ claimStop: null, usageLimit: null }, { team: "NS" });
    await client.supervisor.report({ pid: 42 }, { team: "NS" });
    const wt = await runWithPr(client, "WT-1", 7);
    const ab = await runWithPr(client, "NS-1", 8);
    const wtCheck = await client.checks.record({ runId: wt.id, ...check });
    const abCheck = await client.checks.record({ runId: ab.id, ...check });
    // The release lists both PRs, so only the team keeps the check of WT waiting.
    const rel = await release(client, "done", [7, 8], "NS");
    expect(rel.team).toBe("NS");
    const [checkRun, ...more] = await checkRuns(client);
    expect(more).toEqual([]);
    expect(await client.watches.get(checkRun!.watchId!)).toMatchObject({ issue: null, team: "NS" });
    expect((await client.watches.checks(checkRun!.watchId!)).map((x) => x.id)).toEqual([abCheck.id]);
    expect((await client.watches.checks(wt.watchId!)).map((x) => [x.id, x.status])).toEqual([[wtCheck.id, "waiting"]]);
    expect(await client.runs.claim({ team: "WT" })).toBeNull();
    expect(await client.runs.claim({ team: "NS" })).toMatchObject({ id: checkRun!.id, status: "running" });
  });

  it("a live release with no matching waiting check makes no watch and no run, and a check whose PR it does not bring stays waiting", async () => {
    const { client } = await setup();
    const run = await runWithPr(client, "WT-1", 7);
    const recorded = await client.checks.record({ runId: run.id, ...check });
    const watchesBefore = (await client.watches.list()).length;
    await release(client, "done", [9]);
    // Only the watch of the release.
    expect(await client.watches.list()).toHaveLength(watchesBefore + 1);
    expect((await client.runs.list()).filter((r) => r.kind === "check")).toEqual([]);
    expect(await client.watches.checks(run.watchId!)).toEqual([recorded]);
    // A release with no PRs, and a failed release with the PR, start nothing too.
    await release(client, "done", []);
    await release(client, "failed", [7]);
    expect((await client.runs.list()).filter((r) => r.kind === "check")).toEqual([]);
    expect(await client.watches.checks(run.watchId!)).toEqual([recorded]);
    // A watch without a PR waits.
    const noPr = await agentRun(client, "WT-2");
    const other = await client.checks.record({ runId: noPr.id, ...check });
    await release(client, "done", [7]);
    expect((await client.watches.checks(noPr.watchId!))[0]).toEqual(other);
  });

  it("a running check is not started again by a later release", async () => {
    const { client, recorded } = await running();
    const before = await client.watches.checks(recorded.watchId);
    await release(client, "done", [7]);
    expect((await client.runs.list()).filter((r) => r.kind === "check")).toHaveLength(1);
    expect(await client.watches.checks(recorded.watchId)).toEqual(before);
  });

  it("drops the waiting checks when a watch with no PR closes", async () => {
    const { client } = await setup();
    const run = await agentRun(client, "WT-1");
    const recorded = await client.checks.record({ runId: run.id, ...check });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(run.watchId!);
    const [dropped] = await client.watches.checks(run.watchId!);
    expect(dropped).toMatchObject({
      id: recorded.id,
      status: "dropped",
      resultBody: "The watch closed with no PR, so no release brings it.",
      doneAt: expect.any(String),
    });
  });

  it("keeps the waiting checks when a watch with a PR closes with no known merge, and the release with the PR starts them", async () => {
    const { client } = await setup();
    const run = await runWithPr(client, "WT-1", 7);
    const recorded = await client.checks.record({ runId: run.id, ...check });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(run.watchId!);
    expect(await client.watches.checks(run.watchId!)).toEqual([recorded]);
    const rel = await release(client, "done", [7]);
    expect(await checkRuns(client)).toHaveLength(1);
    expect((await client.watches.checks(run.watchId!))[0]).toMatchObject({ id: recorded.id, status: "running", releaseId: rel.id });
  });

  it("a live release starts the check of a PR that merged before it started, also when the release does not list the PR", async () => {
    const { client } = await setup();
    // A stacked PR merges into the branch of its base PR, so no release lists it.
    const run = await runWithPr(client, "WT-1", 8);
    const recorded = await client.checks.record({ runId: run.id, ...check });
    await merge(client, run);
    const rel = await release(client, "done", [7]);
    const [checkRun] = await checkRuns(client);
    expect((await client.watches.checks(run.watchId!))[0]).toMatchObject({ id: recorded.id, status: "running", releaseId: rel.id, checkRunId: checkRun!.id });
    expect(await checkRuns(client)).toHaveLength(1);
  });

  it("a check that an agent records after the release that brought its PR starts with the next release", async () => {
    const { client } = await setup();
    const run = await runWithPr(client, "WT-1", 7);
    await merge(client, run);
    await release(client, "done", [7]);
    const recorded = await client.checks.record({ runId: run.id, ...check });
    expect(recorded.status).toBe("waiting");
    const rel = await release(client, "done", [8]);
    expect((await client.watches.checks(run.watchId!))[0]).toMatchObject({ id: recorded.id, status: "running", releaseId: rel.id });
  });

  it("a check of a PR that merged after the release started stays waiting", async () => {
    const { client } = await setup();
    const run = await runWithPr(client, "WT-1", 8);
    const recorded = await client.checks.record({ runId: run.id, ...check });
    await merge(client, run, new Date(Date.now() + 3_600_000).toISOString());
    await release(client, "done", [7]);
    expect(await checkRuns(client)).toEqual([]);
    expect(await client.watches.checks(run.watchId!)).toEqual([recorded]);
  });

  it("a release with no PRs starts no check, also of a PR that merged before it started", async () => {
    const { client } = await setup();
    const run = await runWithPr(client, "WT-1", 8);
    const recorded = await client.checks.record({ runId: run.id, ...check });
    await merge(client, run);
    await release(client, "done", []);
    expect(await checkRuns(client)).toEqual([]);
    expect(await client.watches.checks(run.watchId!)).toEqual([recorded]);
  });

  it("a release of Watch Tower does not start the check of a PR in another repo, also with the same number or a merge", async () => {
    const { client } = await setup();
    const same = await runWithPr(client, "WT-1", 7, "https://github.com/buzdyk/hapsland/pull/7");
    const a = await client.checks.record({ runId: same.id, ...check });
    const merged = await runWithPr(client, "WT-2", 8, "https://github.com/buzdyk/hapsland/pull/8");
    const b = await client.checks.record({ runId: merged.id, ...check });
    await merge(client, merged);
    const watchesBefore = (await client.watches.list()).length;
    await release(client, "done", [7]);
    // Only the watch of the release.
    expect(await client.watches.list()).toHaveLength(watchesBefore + 1);
    expect(await checkRuns(client)).toEqual([]);
    expect(await client.watches.checks(same.watchId!)).toEqual([a]);
    expect(await client.watches.checks(merged.watchId!)).toEqual([b]);
  });

  it("compares the owner and the repo of the PRs with no case", async () => {
    const { client } = await setup();
    const run = await runWithPr(client, "WT-1", 7, "https://github.com/Buzdyk/WatchTower/pull/7");
    const recorded = await client.checks.record({ runId: run.id, ...check });
    await release(client, "done", [7]);
    expect((await client.watches.checks(run.watchId!))[0]).toMatchObject({ id: recorded.id, status: "running" });
  });

  it("a passed result makes the check passed, and nothing goes to the user", async () => {
    const { client, recorded, checkRun } = await running();
    const done = await client.checks.result(recorded.id, { runId: checkRun.id, result: "passed", body: "GET /asks gave 200 with 3 asks." });
    expect(done).toMatchObject({ status: "passed", resultBody: "GET /asks gave 200 with 3 asks.", extractionId: null, askId: null, doneAt: expect.any(String) });
    expect(await client.asks.list()).toEqual([]);
    expect(await client.watches.extractions(checkRun.watchId!)).toEqual([]);
  });

  it("a failed result makes the check failed, with an extraction on the check watch", async () => {
    const { client, recorded, checkRun } = await running();
    const done = await client.checks.result(recorded.id, { runId: checkRun.id, result: "failed", body: "GET /asks gave 500." });
    expect(done).toMatchObject({ status: "failed", resultBody: "GET /asks gave 500.", askId: null });
    const [extraction] = await client.watches.extractions(checkRun.watchId!);
    expect(extraction).toMatchObject({ id: done.extractionId, runId: checkRun.id, status: "unfiled", team: "WT", title: `Release check failed: ${check.title}` });
    for (const part of [check.body, PR(7), SHA, "GET /asks gave 500."]) expect(extraction!.body).toContain(part);
    expect(await client.asks.list()).toEqual([]);
  });

  it("the extraction of a failed check has the team of the issue of the watch of the check", async () => {
    const { client } = await setup();
    await client.runner.report({ claimStop: null, usageLimit: null }, { team: "NS" });
    await client.supervisor.report({ pid: 42 }, { team: "NS" });
    const source = await runWithPr(client, "NS-4", 7);
    const recorded = await client.checks.record({ runId: source.id, ...check });
    await release(client, "done", [7], "NS");
    const checkRun = await claimCheckRun(client, "NS");
    await client.checks.result(recorded.id, { runId: checkRun.id, result: "failed", body: "GET /asks gave 500." });
    const [extraction] = await client.watches.extractions(checkRun.watchId!);
    expect(extraction).toMatchObject({ team: "NS", title: `Release check failed: ${check.title}` });
  });

  it("the extraction of a failed check has the team of the issue of any team with a runner report", async () => {
    const { client } = await setup({ teams: ["OPS"] });
    await client.runner.report({ claimStop: null, usageLimit: null }, { team: "OPS" });
    await client.supervisor.report({ pid: 42 }, { team: "OPS" });
    const source = await runWithPr(client, "OPS-4", 7);
    const recorded = await client.checks.record({ runId: source.id, ...check });
    await release(client, "done", [7], "OPS");
    const checkRun = await claimCheckRun(client, "OPS");
    await client.checks.result(recorded.id, { runId: checkRun.id, result: "failed", body: "GET /asks gave 500." });
    const [extraction] = await client.watches.extractions(checkRun.watchId!);
    expect(extraction).toMatchObject({ team: "OPS", title: `Release check failed: ${check.title}` });
  });

  it("the extraction of a failed check has the team WT when the team of the issue has no runner report", async () => {
    const { client, db } = await setup();
    const source = await runWithPr(client, "WT-4", 7);
    await db.execute(sql`UPDATE watches SET issue = 'ZZ-4' WHERE id = ${source.watchId!}`);
    const recorded = await client.checks.record({ runId: source.id, ...check });
    await release(client, "done", [7]);
    const checkRun = await claimCheckRun(client);
    await client.checks.result(recorded.id, { runId: checkRun.id, result: "failed", body: "GET /asks gave 500." });
    const [extraction] = await client.watches.extractions(checkRun.watchId!);
    expect(extraction).toMatchObject({ team: "WT", title: `Release check failed: ${check.title}` });
  });

  it("a needs-user result makes the check needs-user, with an ask on the check watch with the steps", async () => {
    const { client, recorded, checkRun } = await running();
    const steps = "Open the Asks page and press Done on an ask.";
    const done = await client.checks.result(recorded.id, { runId: checkRun.id, result: "needs-user", body: steps });
    expect(done).toMatchObject({ status: "needs-user", resultBody: steps, extractionId: null });
    const [ask] = await client.watches.asks(checkRun.watchId!);
    expect(ask).toMatchObject({ id: done.askId, runId: checkRun.id, status: "open", title: `Release check: ${check.title}` });
    for (const part of [steps, check.body, PR(7), SHA]) expect(ask!.body).toContain(part);
  });

  it("a needs-user result copies the url and the label of the page of the action to the ask", async () => {
    const { client, recorded, checkRun } = await running();
    const url = "https://github.com/buzdyk/watchtower/releases/tag/v1";
    const done = await client.checks.result(recorded.id, { runId: checkRun.id, result: "needs-user", body: "Open the release.", url, urlLabel: "Release v1" });
    expect(await client.asks.list()).toEqual([
      expect.objectContaining({ id: done.askId, url, urlLabel: "Release v1", runKind: "check", watchIssue: null, watchIssueTitle: null }),
    ]);
  });

  it("a passed result ignores the url and the label: it makes no ask", async () => {
    const { client, recorded, checkRun } = await running();
    const page = { url: "https://a.io/x", urlLabel: "A" };
    expect(await client.checks.result(recorded.id, { runId: checkRun.id, result: "passed", body: "It passed.", ...page })).toMatchObject({ status: "passed", askId: null });
    expect(await client.asks.list()).toEqual([]);
  });

  it("a needs-user result with a javascript: url gives 400, with no ask and no result", async () => {
    const { client, call, recorded, checkRun } = await running();
    for (const body of [
      { runId: checkRun.id, result: "needs-user", body: "Open the release.", url: "javascript:alert(1)" },
      { runId: checkRun.id, result: "needs-user", body: "Open the release.", urlLabel: "Release v1" },
    ]) {
      expect((await call("POST", `/checks/${recorded.id}/result`, body)).status).toBe(400);
    }
    expect(await client.asks.list()).toEqual([]);
    expect((await client.watches.checks(checkRun.watchId!))[0]).toMatchObject({ id: recorded.id, status: "running", askId: null, resultBody: null });
  });

  it("the end of the check run gives each check that is still running to the user, and the watch closes as an ops watch", async () => {
    const { client, source, recorded, checkRun } = await running();
    const other = await client.checks.record({ runId: source.id, ...check, title: "Too late" });
    expect(other.status).toBe("waiting");
    await client.runs.update(checkRun.id, { status: "done" });
    const [ended] = await client.watches.checks(checkRun.watchId!);
    expect(ended).toMatchObject({ id: recorded.id, status: "needs-user", askId: expect.any(String), doneAt: expect.any(String) });
    const [ask] = await client.watches.asks(checkRun.watchId!);
    expect(ask).toMatchObject({ id: ended!.askId, title: `Release check: ${check.title}` });
    expect(ask!.body).toContain("gave no result");
    // A project has no live stack: the ask names none.
    expect(ask!.body).toContain("Do the check by hand, then mark this ask done.");
    expect(ask!.body).not.toMatch(/live stack/);
    expect((await client.watches.get(checkRun.watchId!)).doneAt).not.toBeNull();
    expect((await client.watches.checks(source.watchId!)).find((x) => x.id === other.id)?.status).toBe("waiting");
  });

  it("a failed check keeps the check watch open after the run: its extraction is unfiled", async () => {
    const { client, recorded, checkRun } = await running();
    await client.checks.result(recorded.id, { runId: checkRun.id, result: "failed", body: "It gave 500." });
    await client.runs.update(checkRun.id, { status: "done" });
    expect((await client.watches.get(checkRun.watchId!)).doneAt).toBeNull();
    expect((await client.watches.checks(checkRun.watchId!))[0]!.status).toBe("failed");
  });

  it("a second result for the same check gives 409, and a result of another run or for an unknown check too", async () => {
    const { call, client, source, recorded, checkRun } = await running();
    const first = await client.checks.result(recorded.id, { runId: checkRun.id, result: "passed", body: "It works." });
    expect(await call("POST", `/checks/${recorded.id}/result`, { runId: checkRun.id, result: "failed", body: "No." })).toEqual({
      status: 409,
      body: { error: "the check is already passed" },
    });
    expect((await client.watches.checks(checkRun.watchId!))[0]).toEqual(first);
    const waiting = await client.checks.record({ runId: source.id, ...check });
    expect(await call("POST", `/checks/${waiting.id}/result`, { runId: checkRun.id, result: "passed", body: "It works." })).toEqual({
      status: 409,
      body: { error: "the check is not a check of the run" },
    });
    expect(await call("POST", `/checks/${waiting.id}/result`, { runId: source.id, result: "passed", body: "It works." })).toEqual({
      status: 409,
      body: { error: "the check is not a check of the run" },
    });
    expect(await call("POST", "/checks/missing/result", { runId: checkRun.id, result: "passed", body: "x" })).toEqual({
      status: 404,
      body: { error: "check not found" },
    });
    expect((await call("POST", `/checks/${waiting.id}/result`, { runId: checkRun.id, result: "other", body: "x" })).status).toBe(400);
  });

  it("the same result again from the check run gets the stored check, and adds nothing", async () => {
    const { call, client, recorded, checkRun } = await running();
    const input = { runId: checkRun.id, result: "failed", body: "GET /asks gave 500." };
    const first = await call("POST", `/checks/${recorded.id}/result`, input);
    expect(first.status).toBe(200);
    expect(await call("POST", `/checks/${recorded.id}/result`, input)).toEqual(first);
    expect(await client.watches.extractions(checkRun.watchId!)).toHaveLength(1);
    expect(await call("POST", `/checks/${recorded.id}/result`, { ...input, body: "Other." })).toEqual({
      status: 409,
      body: { error: "the check is already failed" },
    });
  });

  it("a check watch takes no other run", async () => {
    const { call, checkRun } = await running();
    const res = await call("POST", `/watches/${checkRun.watchId}/runs`, { kind: "scoping", prompt: "Hi" });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("a check watch takes no other run, not a scoping run");
  });

  // The check runs share the one test watch of the test PR (ADR 0027): one check run at a time.
  it("the claim skips a queued check run while another check run is running, waiting or interrupted, and gives it after the end", async () => {
    const { client } = await setup();
    for (const n of [7, 8]) {
      const source = await runWithPr(client, `WT-${n}`, n);
      await client.checks.record({ runId: source.id, ...check });
      await client.runs.update(source.id, { status: "done" });
      await release(client, "done", [n]);
    }
    // The list gives the newest run first.
    const [second, first] = await checkRuns(client);
    expect([first!.status, second!.status]).toEqual(["queued", "queued"]);

    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: first!.id, status: "running" });
    // The second check run stays in the queue, and the claim gives the other runs.
    const dev = await startRun(client, "WT-9");
    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: dev.id, status: "running" });
    expect(await client.runs.claim({ team: "WT" })).toBeNull();
    await client.runs.update(first!.id, { status: "waiting" });
    expect(await client.runs.claim({ team: "WT" })).toBeNull();
    await client.runs.update(first!.id, { status: "running" });
    await client.runs.interrupt(first!.id, "The runner stopped.");
    expect(await client.runs.claim({ team: "WT" })).toBeNull();
    expect((await client.runs.get(second!.id)).status).toBe("queued");

    await client.runs.update(first!.id, { status: "failed", error: "Stopped." });
    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: second!.id, status: "running" });
  });

  it("skips a forced queued check run while another check run is active", async () => {
    const { client } = await setup();
    const { first, second } = await twoCheckRuns(client);
    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: first.id, status: "running" });
    expect((await client.runs.startNow(second.id)).forcedAt).not.toBeNull();
    expect(await client.runs.claim({ team: "WT", forced: true })).toBeNull();
    expect(await client.runs.claim({ team: "WT" })).toBeNull();
    expect((await client.runs.get(second.id)).status).toBe("queued");
    await client.runs.update(first.id, { status: "done" });
    expect(await client.runs.claim({ team: "WT", forced: true })).toMatchObject({ id: second.id, status: "running" });
  });

  // Two queued check runs of two releases, oldest first.
  async function twoCheckRuns(client: Client) {
    const ended = [];
    for (const n of [7, 8]) {
      const source = await runWithPr(client, `WT-${n}`, n);
      await client.checks.record({ runId: source.id, ...check });
      await client.runs.update(source.id, { status: "done" });
      ended.push(await release(client, "done", [n]));
    }
    const [second, first] = await checkRuns(client);
    return { first: first!, second: second!, firstRelease: ended[0]! };
  }

  // Each route that gives the run: GET /runs/:id, GET /runs, GET /watches/:id and GET /in-progress.
  async function waitsOf(client: Client, run: { id: string; watchId: string | null }) {
    const listed = (await client.runs.list()).find((r) => r.id === run.id)!;
    const ofWatch = (await client.watches.get(run.watchId!)).runs.find((r) => r.id === run.id)!;
    const latest = (await client.inProgress.list()).find((w) => w.id === run.watchId)!.latestRun!;
    const waits = [(await client.runs.get(run.id)).waitsForCheck, listed.waitsForCheck, ofWatch.waitsForCheck, latest.waitsForCheck];
    expect(new Set(waits.map((w) => JSON.stringify(w))).size).toBe(1);
    return waits[0];
  }

  it("waitsForCheck names the active check run, its watch and its release on a queued check run, and is null after it ends", async () => {
    const { client } = await setup();
    const { first, second, firstRelease } = await twoCheckRuns(client);
    // No check run is active.
    expect(await waitsOf(client, first)).toBeNull();
    expect(await waitsOf(client, second)).toBeNull();

    await client.runs.claim({ team: "WT" });
    const wait = { runId: first.id, watchId: first.watchId, release: { id: firstRelease.id, sha: SHA } };
    expect(await waitsOf(client, second)).toEqual(wait);
    // The active check run itself does not wait, and a run of another kind does not wait.
    expect(await waitsOf(client, first)).toBeNull();
    const dev = await startRun(client, "WT-9");
    expect(await waitsOf(client, dev)).toBeNull();

    await client.runs.update(first.id, { status: "waiting" });
    expect(await waitsOf(client, second)).toEqual(wait);
    await client.runs.update(first.id, { status: "running" });
    await client.runs.interrupt(first.id, "The runner stopped.");
    expect(await waitsOf(client, second)).toEqual(wait);

    await client.runs.update(first.id, { status: "done" });
    expect(await waitsOf(client, second)).toBeNull();
    // The second check run runs: it waits for nothing.
    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: second.id, waitsForCheck: null });
  });

  it("gives a queued check run of a team while a check run of another team is active, and waits only for its own team", async () => {
    const { call, client, db } = await setup();
    await client.runner.report({ claimStop: null, usageLimit: null }, { team: "NS" });
    await client.supervisor.report({ pid: 42 }, { team: "NS" });
    const { first, second } = await twoCheckRuns(client);
    const ab = await runWithPr(client, "NS-1", 9);
    await client.checks.record({ runId: ab.id, ...check });
    await client.runs.update(ab.id, { status: "done" });
    const abRelease = await release(client, "done", [9], "NS");
    const abRun = (await checkRuns(client)).find((r) => r.id !== first.id && r.id !== second.id)!;
    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: first.id, status: "running" });
    // The check run of WT is active: the queued check run of WT waits for it, the one of NS does not.
    expect(await waitsOf(client, second)).toMatchObject({ runId: first.id });
    expect((await client.runs.get(abRun.id)).waitsForCheck).toBeNull();
    const rows = await selectRuns(db).where(sql`${runs.kind} = 'check'`);
    const read = new Map((await toRuns(db, rows)).map((r) => [r.id, r.waitsForCheck]));
    expect([read.get(second.id)?.runId, read.get(abRun.id)]).toEqual([first.id, null]);
    expect(await client.runs.claim({ team: "NS" })).toMatchObject({ id: abRun.id, status: "running", waitsForCheck: null });
    // Now each team has an active check run: the queued check run of WT waits for the one of WT, not of NS.
    expect(await waitsOf(client, second)).toMatchObject({ runId: first.id, release: { id: expect.any(String) } });
    expect((await waitsOf(client, second))!.release!.id).not.toBe(abRelease.id);
    expect(await call("PATCH", `/runs/${second.id}`, { status: "running" })).toEqual({
      status: 409,
      body: { error: `another check run is active: ${first.id}` },
    });
    // The check run of NS goes to waiting and back to running while the check run of WT is still active.
    expect((await call("PATCH", `/runs/${abRun.id}`, { status: "waiting" })).status).toBe(200);
    expect((await call("PATCH", `/runs/${abRun.id}`, { status: "running" })).status).toBe(200);
    await client.runs.update(first.id, { status: "done" });
    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: second.id, status: "running" });
  });

  // A route reads a check run while it is queued, and a claim then makes it running before the route reads the
  // active check run.
  it("waitsForCheck of a queued check run is null when the active check run is the run itself", async () => {
    const { client, db } = await setup();
    const source = await runWithPr(client, "WT-7", 7);
    await client.checks.record({ runId: source.id, ...check });
    await client.runs.update(source.id, { status: "done" });
    await release(client, "done", [7]);
    const [cr] = await checkRuns(client);
    const rows = await selectRuns(db).where(eq(runs.watchId, cr!.watchId!));
    expect(rows.map((r) => r.run.status)).toEqual(["queued"]);

    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: cr!.id, status: "running" });
    expect((await toRuns(db, rows))[0]!.waitsForCheck).toBeNull();
    expect((await withStack(db, rows[0]!.run)).waitsForCheck).toBeNull();
  });

  it("PATCH to running of a check run gives 409 that names the active check run, and the run does not change", async () => {
    const { call, client } = await setup();
    const { first, second } = await twoCheckRuns(client);
    await client.runs.claim({ team: "WT" });
    const before = await client.runs.get(second.id);
    for (const status of ["running", "waiting", "interrupted"] as const) {
      if (status === "waiting") await client.runs.update(first.id, { status: "waiting" });
      if (status === "interrupted") {
        await client.runs.update(first.id, { status: "running" });
        await client.runs.interrupt(first.id, "The runner stopped.");
      }
      expect(await call("PATCH", `/runs/${second.id}`, { status: "running" })).toEqual({
        status: 409,
        body: { error: `another check run is active: ${first.id}` },
      });
      expect(await client.runs.get(second.id)).toEqual(before);
    }
    // A change to queued, and a change to running of a run of another kind, are as before.
    expect(await client.runs.update(second.id, { status: "queued" })).toMatchObject({ status: "queued" });
    const dev = await startRun(client, "WT-9");
    expect(await client.runs.update(dev.id, { status: "running" })).toMatchObject({ status: "running" });
    // The active check run itself goes running again: it is not another check run.
    expect(await client.runs.update(first.id, { status: "running" })).toMatchObject({ status: "running" });

    await client.runs.update(first.id, { status: "done" });
    expect(await client.runs.update(second.id, { status: "running" })).toMatchObject({ status: "running", waitsForCheck: null });
  });
});

// The merged-PR poll of the runner reads the watches with waiting checks, and drops them for a closed PR or a PR in
// another repo (ADR 0024).
describe("the poll of waiting checks", () => {
  // A watch with PR n and one waiting check. done: its run ends and the user marks it done.
  async function waiting(client: Client, issue: string, n: number, { done = false, url = PR(n) } = {}) {
    const run = await runWithPr(client, issue, n, url);
    const recorded = await client.checks.record({ runId: run.id, ...check });
    if (done) {
      await client.runs.update(run.id, { status: "done" });
      await client.watches.done(run.watchId!);
    }
    return { run, recorded };
  }

  it("GET /checks/waiting lists each watch with a PR and a waiting check once, open or done, and no watch without a PR", async () => {
    const { client } = await setup();
    const open = await waiting(client, "WT-1", 7);
    await client.checks.record({ runId: open.run.id, ...check, title: "Second" });
    const done = await waiting(client, "WT-2", 8, { done: true });
    const noPr = await agentRun(client, "WT-3");
    await client.checks.record({ runId: noPr.id, ...check });
    // A watch whose checks all run is not in the list.
    await waiting(client, "WT-4", 9);
    await release(client, "done", [9]);
    const doneWatch = await client.watches.get(done.run.watchId!);
    expect(await client.checks.waiting()).toEqual([
      { watchId: open.run.watchId, prUrl: PR(7), doneAt: null, prMergedAt: null },
      { watchId: done.run.watchId, prUrl: PR(8), doneAt: doneWatch.doneAt, prMergedAt: null },
    ]);
  });

  it("drops the waiting checks of a done watch whose PR closed, with the reason, and the watch leaves the list", async () => {
    const { call, client } = await setup();
    const { run, recorded } = await waiting(client, "WT-1", 7, { done: true });
    const res = await call("POST", `/watches/${run.watchId}/checks/drop`, { prUrl: PR(7), reason: "closed" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        ...recorded,
        status: "dropped",
        resultBody: "The PR of the watch closed without a merge, so no release brings it.",
        doneAt: expect.any(String),
      },
    ]);
    expect(await client.watches.checks(run.watchId!)).toEqual(res.body);
    expect(await client.checks.waiting()).toEqual([]);
    // A release with the PR starts nothing.
    await release(client, "done", [7]);
    expect(await checkRuns(client)).toEqual([]);
  });

  it("drops the waiting checks of a PR in another repo, also on an open watch, and leaves the running checks", async () => {
    const { client } = await setup();
    const url = "https://github.com/buzdyk/hapsland/pull/7";
    const { run, recorded } = await waiting(client, "WT-1", 7, { url });
    const other = await waiting(client, "WT-2", 8);
    await release(client, "done", [8]);
    const dropped = await client.watches.dropChecks(run.watchId!, { prUrl: url, reason: "other-repo" });
    expect(dropped).toEqual([
      {
        ...recorded,
        status: "dropped",
        resultBody: "The PR of the watch is in another repo than the repo of the runner of its team. Only a release of that repo runs the check.",
        doneAt: expect.any(String),
      },
    ]);
    // A project runner drops other-repo against its own repo: the text names no Watch Tower.
    expect(dropped[0]!.resultBody).not.toMatch(/watch ?tower/i);
    expect(await client.watches.dropChecks(other.run.watchId!, { prUrl: PR(8), reason: "other-repo" })).toEqual([]);
    expect((await client.watches.checks(other.run.watchId!))[0]!.status).toBe("running");
  });

  it("keeps the waiting checks of an open watch whose PR closed: the user can reopen the PR", async () => {
    const { client } = await setup();
    const { run, recorded } = await waiting(client, "WT-1", 7);
    expect(await client.watches.dropChecks(run.watchId!, { prUrl: PR(7), reason: "closed" })).toEqual([]);
    expect(await client.watches.checks(run.watchId!)).toEqual([recorded]);
  });

  it("writes nothing and returns [] for a prUrl that is not the PR of the watch, or a watch with no waiting check", async () => {
    const { call, client } = await setup();
    const { run, recorded } = await waiting(client, "WT-1", 7, { done: true });
    expect(await client.watches.dropChecks(run.watchId!, { prUrl: PR(8), reason: "closed" })).toEqual([]);
    expect(await client.watches.checks(run.watchId!)).toEqual([recorded]);
    expect(await client.watches.dropChecks(run.watchId!, { prUrl: PR(7), reason: "closed" })).toHaveLength(1);
    expect(await client.watches.dropChecks(run.watchId!, { prUrl: PR(7), reason: "closed" })).toEqual([]);
    const noPr = await agentRun(client, "WT-2");
    expect(await client.watches.dropChecks(noPr.watchId!, { prUrl: PR(9), reason: "other-repo" })).toEqual([]);
    expect((await call("POST", `/watches/${run.watchId}/checks/drop`, { prUrl: PR(7), reason: "open" })).status).toBe(400);
    expect((await call("POST", "/watches/missing/checks/drop", { prUrl: PR(7), reason: "closed" })).status).toBe(404);
  });

  it("keeps the waiting checks when prUrl is a PR of another repo with the same number: the watch got a new PR", async () => {
    const { client } = await setup();
    const { run, recorded } = await waiting(client, "WT-1", 12, { done: true });
    const old = "https://github.com/buzdyk/hapsland/pull/12";
    expect(await client.watches.dropChecks(run.watchId!, { prUrl: old, reason: "other-repo" })).toEqual([]);
    expect(await client.watches.dropChecks(run.watchId!, { prUrl: old, reason: "closed" })).toEqual([]);
    expect(await client.watches.checks(run.watchId!)).toEqual([recorded]);
  });

  it("the merge of the PR of a done watch sets prMergedAt, the watch stays done, and the next release starts its check", async () => {
    const { client } = await setup();
    const { run, recorded } = await waiting(client, "WT-1", 7, { done: true });
    const before = await client.watches.get(run.watchId!);
    const mergedAt = new Date().toISOString();
    const { watch, blocked } = await client.watches.merged(run.watchId!, { prUrl: PR(7), mergedAt });
    expect(blocked).toBeNull();
    expect(watch).toMatchObject({ doneAt: before.doneAt, prMergedAt: mergedAt, mergeDoneAt: null });
    expect(await client.checks.waiting()).toEqual([{ watchId: run.watchId, prUrl: PR(7), doneAt: before.doneAt, prMergedAt: mergedAt }]);
    // A stacked PR: the release does not list it, and it starts after the merge.
    const rel = await release(client, "done", [9]);
    expect((await client.watches.checks(run.watchId!))[0]).toMatchObject({ id: recorded.id, status: "running", releaseId: rel.id });
  });
});
