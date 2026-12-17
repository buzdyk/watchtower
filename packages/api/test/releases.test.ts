import { afterEach, describe, expect, it, vi } from "vitest";
import { type Client, INTERRUPT_LIMIT, type PutRelease, Release, releaseIs, Run } from "@watchtower/contract";
import { eq } from "drizzle-orm";
import { releases } from "../src/db/schema.ts";
import { agentRun, setup } from "./helpers.ts";

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const SHA3 = "3".repeat(40);
const PR = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;
const pr = (n: number) => ({ number: n, title: `PR ${n}`, url: PR(n) });
const commit = (c: string) => ({ sha: c.repeat(40), subject: `Commit ${c}`, url: `https://github.com/buzdyk/watchtower/commit/${c.repeat(40)}` });
const TAG_URL = (n: number) => `https://github.com/buzdyk/watchtower/releases/tag/release-${n}`;

// A release run that the supervisor claimed, with its release as GET /releases/:id gives it: no summary.
async function startRelease(client: Client, team = "WT") {
  const { started, run } = await client.ops.start({ action: "release", team });
  expect(started).toBe(true);
  await client.runs.claim({ kind: "ops", team });
  const { summary: _, ...release } = (await client.releases.list()).find((r) => r.runId === run.id)!;
  return { run, release };
}

// The supervisor reports the end, and the run ends, so that the next ops run can start.
async function endRelease(client: Client, runId: string, status: "done" | "failed", sha: string) {
  const release = await client.releases.finish(runId, { status, sha, failedStep: status === "failed" ? "make install" : null, prs: [] });
  await client.runs.update(runId, { status });
  return release;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("releases", () => {
  it("POST /ops with release makes the run and its running release, and GET gives 404 for an unknown release", async () => {
    const { call, client } = await setup();
    const res = await call("POST", "/ops", { action: "release", team: "WT" });
    expect(res.status).toBe(201);
    const run = Run.parse(res.body);
    expect(run).toMatchObject({ kind: "ops", opsAction: "release", status: "queued", issue: null });
    const list = await client.releases.list();
    expect(list).toEqual([
      {
        id: expect.any(String),
        runId: run.id,
        team: "WT",
        status: "running",
        sha: null,
        prevSha: null,
        failedStep: null,
        prs: [],
        commits: [],
        prsError: null,
        testFailures: [],
        startedAt: run.createdAt,
        finishedAt: null,
        number: null,
        tag: null,
        githubUrl: null,
        commentedIssues: [],
        publishedAt: null,
        publishError: null,
        summary: null,
      },
    ]);
    const { summary: _, ...release } = list[0]!;
    expect(Release.parse(release)).toEqual(release);
    expect(list[0]).not.toHaveProperty("seq");
    expect(await client.releases.get(release.id)).toEqual(release);
    expect(await call("GET", "/releases/nope")).toEqual({ status: 404, body: { error: "release not found" } });
  });

  it("GET /releases gives each release the summary of its run", async () => {
    const { client } = await setup();
    const first = await startRelease(client);
    await client.releases.finish(first.run.id, { status: "done", sha: SHA1, failedStep: null, prs: [] });
    await client.runs.update(first.run.id, { status: "done", summary: "Released 1111111." });
    const second = await startRelease(client);
    expect((await client.releases.list()).map((r) => [r.runId, r.summary])).toEqual([
      [second.run.id, null],
      [first.run.id, "Released 1111111."],
    ]);
    // GET /releases/:id gives the release without the summary.
    expect(await client.releases.get(first.release.id)).not.toHaveProperty("summary");
  });

  it("makes no release for another ops action", async () => {
    const { client } = await setup();
    await client.ops.start({ action: "pull", team: "WT" });
    expect(await client.releases.list()).toEqual([]);
  });

  it("gives prevSha the sha of the newest done release, not of a failed one", async () => {
    const { client } = await setup();
    const first = await startRelease(client);
    await endRelease(client, first.run.id, "done", SHA1);
    const second = await startRelease(client);
    expect(second.release.prevSha).toBe(SHA1);
    await endRelease(client, second.run.id, "failed", SHA2);
    const third = await startRelease(client);
    expect(third.release.prevSha).toBe(SHA1);
    await endRelease(client, third.run.id, "done", SHA3);
    const fourth = await startRelease(client);
    expect(fourth.release.prevSha).toBe(SHA3);
    // Newest first.
    expect((await client.releases.list()).map((r) => r.runId)).toEqual([fourth, third, second, first].map((r) => r.run.id));
  });

  it("gives 409 with the active ops run and makes no release", async () => {
    const { call, client } = await setup();
    const { run: active } = await client.ops.start({ action: "up", team: "WT" });
    const res = await call("POST", "/ops", { action: "release", team: "WT" });
    expect(res.status).toBe(409);
    expect(Run.parse(res.body).id).toBe(active.id);
    expect(await client.releases.list()).toEqual([]);
    expect((await client.runs.list()).map((r) => r.id)).toEqual([active.id]);
  });

  it("PUT /runs/:id/release ends the release: status, sha, failedStep, prs and finishedAt", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    vi.setSystemTime(new Date("2026-11-01T10:00:00.000Z"));
    const { run, release } = await startRelease(client);
    vi.setSystemTime(new Date("2026-11-01T10:01:00.000Z"));
    const done = await client.releases.finish(run.id, { status: "failed", sha: SHA2, failedStep: "make up", prs: [pr(7)] });
    expect(done).toEqual({
      ...release,
      status: "failed",
      sha: SHA2,
      failedStep: "make up",
      prs: [{ ...pr(7), issue: null }],
      commits: [],
      prsError: null,
      finishedAt: "2026-11-01T10:01:00.000Z",
    });
    expect(release.startedAt).toBe("2026-11-01T10:00:00.000Z");
    expect(await client.releases.get(release.id)).toEqual(done);
  });

  // WT-1154: the supervisor files an extraction for each test file that failed in the test phase of op_resolve.
  it("stores the failed test files, and fills the issue and the state of each extraction", async () => {
    const { client } = await setup();
    const { run, release } = await startRelease(client);
    const filed = await client.extractions.record({ runId: run.id, title: "Test fails: packages/api/test/a.test.ts", team: "WT" });
    const dropped = await client.extractions.record({ runId: run.id, title: "Test fails: packages/api", team: "WT" });
    await client.extractions.file(filed.id, { leftover: true });
    await client.extractions.drop(dropped.id);
    const testFailures = [
      { package: "api", file: "packages/api/test/a.test.ts", extractionId: filed.id },
      { package: "api", file: null, extractionId: dropped.id },
      { package: "web", file: "packages/web/src/b.test.tsx", extractionId: null },
      // A package whose test command did not run keeps notRun.
      { package: "runner", file: null, extractionId: null, notRun: true as const },
    ];
    const body: PutRelease = { status: "done", sha: SHA1, failedStep: null, prs: [], testFailures };
    const done = await client.releases.finish(run.id, body);
    // The web app tells a filing from a dropped extraction and no extraction.
    const states = [{ status: "unfiled", filing: true, error: null }, { status: "dropped", filing: false, error: null }, null, null];
    expect(done.testFailures).toEqual(testFailures.map((f, i) => ({ ...f, issue: null, extraction: states[i] })));
    await client.extractions.link(filed.id, { issue: "WT-77" });
    const linked = testFailures.map((f, i) => ({ ...f, issue: i === 0 ? "WT-77" : null, extraction: i === 0 ? { status: "filed", filing: false, error: null } : states[i] }));
    expect((await client.releases.get(release.id)).testFailures).toEqual(linked);
    expect((await client.releases.list()).find((r) => r.id === release.id)!.testFailures).toEqual(linked);
    // A retry with the same failed test files gets the stored release, and other files get 409.
    expect((await client.releases.finish(run.id, body)).testFailures).toEqual(linked);
    await expect(client.releases.finish(run.id, { ...body, testFailures: testFailures.slice(1) })).rejects.toMatchObject({ status: 409 });
    // A retry without the notRun of a package is another end.
    await expect(client.releases.finish(run.id, { ...body, testFailures: testFailures.map(({ package: p, file, extractionId }) => ({ package: p, file, extractionId })) })).rejects.toMatchObject({ status: 409 });
  });

  // The release row names only the extractions that the supervisor recorded on the ops run of the release.
  it("refuses with 400 a failed test file whose extraction is not of the run, and keeps the release running", async () => {
    const { client } = await setup();
    const first = await startRelease(client);
    const other = await client.extractions.record({ runId: first.run.id, title: "Test fails: packages/api", team: "WT" });
    await endRelease(client, first.run.id, "done", SHA1);
    const { run, release } = await startRelease(client);
    for (const extractionId of [other.id, "00000000-0000-4000-8000-000000000000"]) {
      const body: PutRelease = { status: "done", sha: SHA2, failedStep: null, prs: [], testFailures: [{ package: "api", file: null, extractionId }] };
      await expect(client.releases.finish(run.id, body)).rejects.toMatchObject({ status: 400 });
    }
    expect((await client.releases.get(release.id)).status).toBe("running");
  });

  it("stores the commits with no PR in their order, and none when the body has no field", async () => {
    const { call, client } = await setup();
    const first = await startRelease(client);
    const withCommits = await client.releases.finish(first.run.id, { status: "done", sha: SHA1, failedStep: null, prs: [pr(7)], commits: [commit("b"), commit("a")] });
    expect(withCommits).toMatchObject({ prs: [{ ...pr(7), issue: null }], commits: [commit("b"), commit("a")] });
    expect(await client.releases.get(withCommits.id)).toEqual(withCommits);
    await client.runs.update(first.run.id, { status: "done" });
    // A supervisor from before the field sends no commits.
    const old = await startRelease(client);
    const res = await call("PUT", `/runs/${old.run.id}/release`, { status: "done", sha: SHA2, failedStep: null, prs: [] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ prs: [], commits: [] });
  });

  it("gives 400 for prsError with commits, and keeps the release running", async () => {
    const { call, client } = await setup();
    const { run, release } = await startRelease(client);
    const res = await call("PUT", `/runs/${run.id}/release`, { status: "done", sha: SHA1, failedStep: null, prs: [], commits: [commit("a")], prsError: "A." });
    expect(res.status).toBe(400);
    expect(await client.releases.get(release.id)).toMatchObject({ status: "running", commits: [] });
  });

  it("gives the stored release on a retry with the same commits, and 409 when the commits differ", async () => {
    const { call, client } = await setup();
    const { run } = await startRelease(client);
    const body: PutRelease = { status: "done", sha: SHA2, failedStep: null, prs: [], commits: [commit("a"), commit("b")] };
    const ended = await client.releases.finish(run.id, body);
    expect(await call("PUT", `/runs/${run.id}/release`, body)).toEqual({ status: 200, body: ended });
    const { commits: _, ...noField } = body;
    for (const other of [
      { ...body, commits: [commit("b"), commit("a")] },
      { ...body, commits: [commit("a")] },
      { ...body, commits: [{ ...commit("a"), subject: "Other" }, commit("b")] },
      noField,
    ]) {
      expect(await call("PUT", `/runs/${run.id}/release`, other), JSON.stringify(other)).toEqual({
        status: 409,
        body: { error: releaseIs("done") },
      });
    }
    expect(await client.releases.get(ended.id)).toEqual(ended);
  });

  it("stores prsError, the reason why the supervisor could not read the PR list, and null when the body has null or no field", async () => {
    const { call, client } = await setup();
    const error = "The release has no PR list: the supervisor cannot read the PRs since 111111111111: git log exited with 128.";
    const failed = await startRelease(client);
    const withError = await client.releases.finish(failed.run.id, { status: "failed", sha: SHA2, failedStep: "make up", prs: [], prsError: error });
    expect(withError).toMatchObject({ status: "failed", prs: [], prsError: error });
    expect(await client.releases.get(withError.id)).toEqual(withError);
    const retry = { status: "failed", sha: SHA2, failedStep: "make up", prs: [], prsError: error };
    expect(await call("PUT", `/runs/${failed.run.id}/release`, retry)).toEqual({ status: 200, body: withError });
    await client.runs.update(failed.run.id, { status: "failed" });
    const read = await startRelease(client);
    expect(await client.releases.finish(read.run.id, { status: "done", sha: SHA2, failedStep: null, prs: [], prsError: null })).toMatchObject({ prs: [], prsError: null });
    await client.runs.update(read.run.id, { status: "done" });
    // A supervisor from before the field sends no prsError.
    const old = await startRelease(client);
    const res = await call("PUT", `/runs/${old.run.id}/release`, { status: "done", sha: SHA3, failedStep: null, prs: [] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ prs: [], prsError: null });
  });

  it("a done release with the PR of a waiting check starts no check: no watch, no run, and the check stays waiting", async () => {
    const { client } = await setup();
    const source = await agentRun(client, "WT-1");
    await client.watches.setPr(source.watchId!, { prUrl: PR(7) });
    const waiting = await client.checks.record({ runId: source.id, title: "The page loads", body: "GET / gives 200." });
    const { run } = await startRelease(client);
    const watchesBefore = await client.watches.list();
    const runsBefore = await client.runs.list();
    const done = await client.releases.finish(run.id, { status: "done", sha: SHA1, failedStep: null, prs: [pr(7)] });
    expect(done).toMatchObject({ status: "done", number: 1, prs: [{ ...pr(7), issue: "WT-1" }], finishedAt: expect.any(String) });
    expect(await client.watches.list()).toEqual(watchesBefore);
    expect(await client.runs.list()).toEqual(runsBefore);
    expect(await client.watches.checks(source.watchId!)).toEqual([waiting]);
  });

  it("fills the issue of each PR from the newest watch with its PR URL, and null without one", async () => {
    const { client } = await setup();
    const { watch: old } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.watches.setPr(old.id, { prUrl: PR(5) });
    const { watch: newer } = await client.watches.create({ issue: "WT-2" }, { team: "WT" });
    await client.watches.setPr(newer.id, { prUrl: PR(5) });
    const { watch: other } = await client.watches.create({ issue: "WT-3" }, { team: "WT" });
    await client.watches.setPr(other.id, { prUrl: PR(6) });
    // The runs of the watches stay queued, and only ops runs count for an active ops run.
    const { run } = await startRelease(client);
    const done = await client.releases.finish(run.id, { status: "done", sha: SHA1, failedStep: null, prs: [pr(5), pr(6), pr(8)] });
    expect(done.prs).toEqual([
      { ...pr(5), issue: "WT-2" },
      { ...pr(6), issue: "WT-3" },
      { ...pr(8), issue: null },
    ]);
  });

  it("gives 404 on a run that is not a release ops run", async () => {
    const { call, client } = await setup();
    const body = { status: "done", sha: SHA1, failedStep: null, prs: [] };
    const { run: pull } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.update(pull.id, { status: "done" });
    const { run: dev } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    for (const id of [pull.id, dev.id, "no-such-run"]) {
      expect((await call("PUT", `/runs/${id}/release`, body)).status, id).toBe(404);
    }
  });

  it("gives 409 on a release that is already done or failed, and keeps it", async () => {
    const { call, client } = await setup();
    for (const status of ["done", "failed"] as const) {
      const { run } = await startRelease(client);
      // The run is still running: only the release ended.
      const ended = await client.releases.finish(run.id, { status, sha: SHA1, failedStep: status === "failed" ? "make install" : null, prs: [] });
      const res = await call("PUT", `/runs/${run.id}/release`, { status: "done", sha: SHA2, failedStep: null, prs: [pr(1)] });
      expect(res, status).toEqual({ status: 409, body: { error: releaseIs(status) } });
      expect(await client.releases.get(ended.id)).toEqual(ended);
      await client.runs.update(run.id, { status });
    }
  });

  it("gives the stored release with 200 on a retry with the same body, also after the run ended, and 409 on another body", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { call, client } = await setup();
    const { run } = await startRelease(client);
    const body: PutRelease = { status: "failed", sha: SHA2, failedStep: "make up", prs: [pr(7), pr(8)] };
    vi.setSystemTime(new Date("2026-11-01T10:01:00.000Z"));
    const ended = await client.releases.finish(run.id, body);
    vi.setSystemTime(new Date("2026-11-01T10:02:00.000Z"));
    expect(await call("PUT", `/runs/${run.id}/release`, body)).toEqual({ status: 200, body: ended });
    expect(ended.finishedAt).toBe("2026-11-01T10:01:00.000Z");
    for (const other of [
      { ...body, sha: SHA3 },
      { ...body, failedStep: "make install" },
      { ...body, prs: [pr(8), pr(7)] },
      { ...body, prs: [{ ...pr(7), title: "Other" }, pr(8)] },
      { ...body, prs: [], prsError: "The release has no PR list." },
    ]) {
      expect(await call("PUT", `/runs/${run.id}/release`, other), JSON.stringify(other)).toEqual({
        status: 409,
        body: { error: releaseIs("failed") },
      });
    }
    await client.runs.update(run.id, { status: "done" });
    vi.setSystemTime(new Date("2026-11-01T10:03:00.000Z"));
    expect(await call("PUT", `/runs/${run.id}/release`, body)).toEqual({ status: 200, body: ended });
    expect((await call("PUT", `/runs/${run.id}/release`, { ...body, sha: SHA3 })).status).toBe(409);
    expect(await client.releases.get(ended.id)).toEqual(ended);
  });

  it("gives 409 on a retry that changes only prsError, also to null or to no field", async () => {
    const { call, client } = await setup();
    const { run } = await startRelease(client);
    const body: PutRelease = { status: "failed", sha: SHA2, failedStep: "make up", prs: [], prsError: "A." };
    const ended = await client.releases.finish(run.id, body);
    expect(await call("PUT", `/runs/${run.id}/release`, body)).toEqual({ status: 200, body: ended });
    const { prsError: _, ...noField } = body;
    for (const other of [{ ...body, prsError: "B." }, { ...body, prsError: null }, noField]) {
      expect(await call("PUT", `/runs/${run.id}/release`, other), JSON.stringify(other)).toEqual({
        status: 409,
        body: { error: releaseIs("failed") },
      });
    }
    expect(await client.releases.get(ended.id)).toEqual(ended);
  });

  it("fails the running release in the write that ends the run with no PUT, for each ended status", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    for (const status of ["done", "failed"] as const) {
      const { run, release } = await startRelease(client);
      vi.setSystemTime(new Date(`2026-11-01T10:0${status === "done" ? 1 : 2}:00.000Z`));
      const ended = await client.runs.update(run.id, { status });
      expect(await client.releases.get(release.id), status).toEqual({
        ...release,
        status: "failed",
        sha: null,
        failedStep: null,
        finishedAt: ended.updatedAt,
      });
      expect(ended.updatedAt).toBe(new Date().toISOString());
    }
  });

  it("fails the running release when the interrupt limit fails the run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    const { run, release } = await startRelease(client);
    for (let i = 0; i < INTERRUPT_LIMIT; i++) {
      await client.runs.interrupt(run.id, "The supervisor restarted.");
      for (const w of await client.wakeups.pending({ kind: "ops", team: "WT" })) await client.wakeups.ack(w.id);
      await client.runs.update(run.id, { status: "running", error: null });
    }
    expect(await client.releases.get(release.id)).toEqual(release);
    vi.setSystemTime(new Date("2026-11-01T10:05:00.000Z"));
    const failed = await client.runs.interrupt(run.id, "The supervisor restarted.");
    expect(failed).toMatchObject({ status: "failed", updatedAt: "2026-11-01T10:05:00.000Z" });
    expect(await client.releases.get(release.id)).toEqual({
      ...release,
      status: "failed",
      sha: null,
      failedStep: null,
      finishedAt: "2026-11-01T10:05:00.000Z",
    });
  });

  it("gives 409 on a run that ended, and keeps the release and the prevSha of the next release", async () => {
    const { call, client } = await setup();
    const first = await startRelease(client);
    await endRelease(client, first.run.id, "done", SHA1);
    for (const status of ["done", "failed"] as const) {
      const { run, release } = await startRelease(client);
      expect(release.prevSha).toBe(SHA1);
      await client.runs.update(run.id, { status });
      const failed = await client.releases.get(release.id);
      const res = await call("PUT", `/runs/${run.id}/release`, { status: "done", sha: SHA2, failedStep: null, prs: [pr(1)] });
      expect(res, status).toEqual({ status: 409, body: { error: `the run is ${status}` } });
      expect(await client.releases.get(release.id)).toEqual(failed);
    }
    expect((await startRelease(client)).release.prevSha).toBe(SHA1);
  });

  it("gives 400 for an unknown field or a bad body, and keeps the release running", async () => {
    const { call, client } = await setup();
    const { run, release } = await startRelease(client);
    const ok = { status: "done", sha: SHA1, failedStep: null, prs: [] };
    for (const body of [
      { ...ok, finishedAt: "2026-11-01T00:00:00.000Z" },
      { ...ok, prs: [{ ...pr(1), issue: "WT-1" }] },
      { ...ok, status: "running" },
      { ...ok, sha: "abc123" },
      { ...ok, failedStep: undefined },
      { ...ok, prs: [{ ...pr(1), url: "not a url" }] },
      { ...ok, failedStep: "make up" },
      { ...ok, prs: [pr(1)], prsError: "The release has no PR list." },
      { ...ok, prsError: "" },
      ...[`${PR(1)}/`, PR(1).replace("https:", "http:"), PR(1).replace("github.com", "www.github.com"), PR(2)].map((url) => ({
        ...ok,
        prs: [{ ...pr(1), url }],
      })),
    ]) {
      expect((await call("PUT", `/runs/${run.id}/release`, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await client.releases.get(release.id)).toEqual(release);
  });

  it("gives a done release the highest number + 1, 1 for the first, and a failed release no number", async () => {
    const { client } = await setup();
    const numbers: (number | null)[] = [];
    for (const [status, sha] of [["done", SHA1], ["failed", SHA2], ["done", SHA2], ["done", SHA3]] as const) {
      const { run } = await startRelease(client);
      expect((await client.releases.get((await client.releases.list())[0]!.id)).number).toBeNull();
      numbers.push((await endRelease(client, run.id, status, sha)).number);
    }
    expect(numbers).toEqual([1, null, 2, 3]);
    // A running release that the end of its run fails gets no number.
    const { run, release } = await startRelease(client);
    await client.runs.update(run.id, { status: "done" });
    expect(await client.releases.get(release.id)).toMatchObject({ status: "failed", number: null });
  });

  it("gives prevSha and number of the releases of the team: 1 and no prevSha for the first release of a team", async () => {
    const { client } = await setup();
    await client.supervisor.report({ pid: 42 }, { team: "AB" });
    const wt1 = await startRelease(client);
    expect(await endRelease(client, wt1.run.id, "done", SHA1)).toMatchObject({ team: "WT", number: 1 });
    const ab1 = await startRelease(client, "AB");
    expect(ab1.release).toMatchObject({ team: "AB", prevSha: null });
    expect(await endRelease(client, ab1.run.id, "done", SHA2)).toMatchObject({ team: "AB", number: 1 });
    const wt2 = await startRelease(client);
    expect(wt2.release.prevSha).toBe(SHA1);
    expect(await endRelease(client, wt2.run.id, "done", SHA3)).toMatchObject({ number: 2 });
    const ab2 = await startRelease(client, "AB");
    expect(ab2.release.prevSha).toBe(SHA2);
    expect(await endRelease(client, ab2.run.id, "done", SHA1)).toMatchObject({ number: 2 });
  });

  it("GET /releases?unpublished=1 with team gives only the releases of the team", async () => {
    const { call, client } = await setup();
    await client.supervisor.report({ pid: 42 }, { team: "AB" });
    const wt = await endRelease(client, (await startRelease(client)).run.id, "done", SHA1);
    const ab = await endRelease(client, (await startRelease(client, "AB")).run.id, "done", SHA2);
    const ids = async (path: string) => ((await call("GET", path)).body as Release[]).map((r) => r.id);
    // Both have number 1.
    expect((await ids("/releases?unpublished=1")).toSorted()).toEqual([wt.id, ab.id].toSorted());
    expect(await ids("/releases?unpublished=1&team=AB")).toEqual([ab.id]);
    expect(await ids("/releases?unpublished=1&team=WT")).toEqual([wt.id]);
  });

  it("keeps the number on a retry of the PUT with the same body", async () => {
    const { call, client } = await setup();
    const { run } = await startRelease(client);
    const body = { status: "done", sha: SHA1, failedStep: null, prs: [] };
    const done = await client.releases.finish(run.id, body as PutRelease);
    expect(done.number).toBe(1);
    expect(await call("PUT", `/runs/${run.id}/release`, body)).toEqual({ status: 200, body: done });
  });

  it("GET /releases?unpublished=1 gives only the done releases with no publishedAt, oldest first", async () => {
    const { call, client, db } = await setup();
    const first = await startRelease(client);
    const one = await endRelease(client, first.run.id, "done", SHA1);
    const second = await startRelease(client);
    await endRelease(client, second.run.id, "failed", SHA2);
    const third = await startRelease(client);
    const two = await endRelease(client, third.run.id, "done", SHA2);
    const fourth = await startRelease(client);
    const three = await endRelease(client, fourth.run.id, "done", SHA3);
    // A release from before the publish step: published, with no tag.
    const fifth = await startRelease(client);
    const four = await endRelease(client, fifth.run.id, "done", "4".repeat(40));
    await db.update(releases).set({ publishedAt: new Date().toISOString() }).where(eq(releases.id, four.id));
    await startRelease(client);
    await client.releases.publish(two.id, { tag: "release-2", githubUrl: TAG_URL(2), commentedIssues: [], done: true, error: null });
    expect(await client.releases.get(four.id)).toMatchObject({ tag: null, publishedAt: expect.any(String) });
    expect((await client.releases.unpublished()).map((r) => r.id)).toEqual([one.id, three.id]);
    expect((await call("GET", "/releases?unpublished=1")).body).toEqual(await client.releases.unpublished());
    // Without the filter: each release.
    expect(await client.releases.list()).toHaveLength(6);
  });

  it("PUT /releases/:id/publish sets the fields, and done sets publishedAt and clears publishError", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { call, client } = await setup();
    const { run } = await startRelease(client);
    const done = await endRelease(client, run.id, "done", SHA1);
    const url = "https://github.com/buzdyk/watchtower/releases/tag/release-1";
    const failed = await client.releases.publish(done.id, {
      tag: "release-1",
      githubUrl: url,
      commentedIssues: ["WT-1"],
      done: false,
      error: "comment on WT-2 failed",
    });
    expect(failed).toEqual({
      ...done,
      tag: "release-1",
      githubUrl: url,
      commentedIssues: ["WT-1"],
      publishedAt: null,
      publishError: "comment on WT-2 failed",
    });
    vi.setSystemTime(new Date("2026-11-01T11:00:00.000Z"));
    const res = await call("PUT", `/releases/${done.id}/publish`, {
      tag: "release-1",
      githubUrl: url,
      commentedIssues: ["WT-2"],
      done: true,
      error: null,
    });
    expect(res).toEqual({
      status: 200,
      body: { ...failed, commentedIssues: ["WT-1", "WT-2"], publishedAt: "2026-11-01T11:00:00.000Z", publishError: null },
    });
    expect(Release.parse(res.body)).toEqual(res.body);
    expect(await client.releases.get(done.id)).toEqual(res.body);
  });

  it("PUT /releases/:id/publish keeps the stored tag and githubUrl when the body has null", async () => {
    const { client } = await setup();
    const { run } = await startRelease(client);
    const done = await endRelease(client, run.id, "done", SHA1);
    const url = "https://github.com/buzdyk/watchtower/releases/tag/release-1";
    await client.releases.publish(done.id, { tag: "release-1", githubUrl: url, commentedIssues: [], done: false, error: "e" });
    const next = await client.releases.publish(done.id, { tag: null, githubUrl: null, commentedIssues: ["WT-1"], done: false, error: "e2" });
    expect(next).toMatchObject({ tag: "release-1", githubUrl: url, commentedIssues: ["WT-1"], publishError: "e2" });
    expect(await client.releases.get(done.id)).toEqual(next);
  });

  it("PUT /releases/:id/publish keeps the union of the old and the new commentedIssues", async () => {
    const { client } = await setup();
    const { run } = await startRelease(client);
    const done = await endRelease(client, run.id, "done", SHA1);
    const step = (commentedIssues: string[]) =>
      client.releases.publish(done.id, { tag: "release-1", githubUrl: null, commentedIssues, done: false, error: "e" });
    expect((await step(["WT-1", "WT-2"])).commentedIssues).toEqual(["WT-1", "WT-2"]);
    expect((await step([])).commentedIssues).toEqual(["WT-1", "WT-2"]);
    expect((await step(["WT-3", "WT-1", "WT-3"])).commentedIssues).toEqual(["WT-1", "WT-2", "WT-3"]);
  });

  it("PUT /releases/:id/publish gives 409 on a release that is not done or is already published, and 404 on an unknown one", async () => {
    const { call, client } = await setup();
    const body = { tag: "release-1", githubUrl: TAG_URL(1), commentedIssues: [], done: true, error: null };
    const first = await startRelease(client);
    const failed = await endRelease(client, first.run.id, "failed", SHA1);
    const second = await startRelease(client);
    const done = await endRelease(client, second.run.id, "done", SHA2);
    const published = await client.releases.publish(done.id, body);
    const { release: running } = await startRelease(client);
    expect(await call("PUT", `/releases/${failed.id}/publish`, body)).toEqual({ status: 409, body: { error: releaseIs("failed") } });
    expect(await call("PUT", `/releases/${running.id}/publish`, body)).toEqual({ status: 409, body: { error: releaseIs("running") } });
    expect(await call("PUT", `/releases/${done.id}/publish`, { ...body, done: false, error: "e" })).toEqual({
      status: 409,
      body: { error: releaseIs("published") },
    });
    expect(await client.releases.get(done.id)).toEqual(published);
    expect(await client.releases.get(failed.id)).toEqual(failed);
    expect(await client.releases.get(running.id)).toEqual(running);
    expect((await call("PUT", "/releases/nope/publish", body)).status).toBe(404);
  });

  it("PUT /releases/:id/publish gives the stored release with 200 on a retry with the same body, and 409 on another body", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { call, client } = await setup();
    const { run } = await startRelease(client);
    const done = await endRelease(client, run.id, "done", SHA1);
    const body = { tag: "release-1", githubUrl: TAG_URL(1), commentedIssues: ["WT-1", "WT-2"], done: true, error: null };
    vi.setSystemTime(new Date("2026-11-01T10:00:00.000Z"));
    const published = await client.releases.publish(done.id, body);
    vi.setSystemTime(new Date("2026-11-01T11:00:00.000Z"));
    // Each key of commentedIssues is in the stored list: the same body.
    for (const again of [body, { ...body, commentedIssues: ["WT-2"] }, { ...body, commentedIssues: [] }]) {
      expect(await call("PUT", `/releases/${done.id}/publish`, again), JSON.stringify(again)).toEqual({ status: 200, body: published });
    }
    for (const other of [
      { ...body, commentedIssues: ["WT-1", "WT-3"] },
      { ...body, done: false, error: "e" },
      { ...body, done: false, error: null },
      { ...body, tag: null, githubUrl: null, done: false },
    ]) {
      expect(await call("PUT", `/releases/${done.id}/publish`, other), JSON.stringify(other)).toEqual({
        status: 409,
        body: { error: releaseIs("published") },
      });
    }
    expect(await client.releases.get(done.id)).toEqual(published);
    expect(published.publishedAt).toBe("2026-11-01T10:00:00.000Z");
  });

  it("PUT /releases/:id/publish gives 409 for a tag or a GitHub URL that is not of the number, and keeps the release", async () => {
    const { call, client } = await setup();
    const { run } = await startRelease(client);
    const done = await endRelease(client, run.id, "done", SHA1);
    const ok = { tag: "release-1", githubUrl: TAG_URL(1), commentedIssues: [], done: false, error: null };
    for (const body of [
      { ...ok, tag: "release-2", githubUrl: TAG_URL(2) },
      { ...ok, tag: "release-2", githubUrl: null },
      { ...ok, tag: null, githubUrl: TAG_URL(2) },
      { ...ok, tag: "release-11", githubUrl: TAG_URL(11), done: true },
    ]) {
      expect(await call("PUT", `/releases/${done.id}/publish`, body), JSON.stringify(body)).toEqual({
        status: 409,
        body: { error: "the tag of the release is release-1" },
      });
    }
    expect(await client.releases.get(done.id)).toEqual(done);
    expect((await call("PUT", `/releases/${done.id}/publish`, ok)).status).toBe(200);
  });

  it("PUT /releases/:id/publish gives 400 for an unknown field or a bad body, and keeps the release", async () => {
    const { call, client } = await setup();
    const { run } = await startRelease(client);
    const done = await endRelease(client, run.id, "done", SHA1);
    const ok = { tag: "release-1", githubUrl: TAG_URL(1), commentedIssues: [], done: false, error: null };
    for (const body of [
      { ...ok, publishedAt: "2026-11-01T00:00:00.000Z" },
      { ...ok, number: 2 },
      { ...ok, githubUrl: "not a url" },
      { ...ok, githubUrl: "javascript:alert(1)" },
      { ...ok, githubUrl: "https://x-access-token:ghp_x@github.com/o/r/releases/tag/release-1" },
      { ...ok, githubUrl: "https://github.com/o/r/pull/3" },
      { ...ok, githubUrl: TAG_URL(2) },
      { ...ok, tag: "v1" },
      { ...ok, done: true, error: "e" },
      { ...ok, done: true, tag: null },
      { ...ok, done: true, githubUrl: null },
      { ...ok, commentedIssues: ["not a key"] },
      { ...ok, done: undefined },
      { ...ok, error: undefined },
    ]) {
      expect((await call("PUT", `/releases/${done.id}/publish`, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await client.releases.get(done.id)).toEqual(done);
  });
});
