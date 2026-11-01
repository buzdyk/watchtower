import { describe, expect, it } from "vitest";
import { type Client, Release, Run } from "@watchtower/contract";
import { setup } from "./helpers.ts";

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const SHA3 = "3".repeat(40);
const PR = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;
const pr = (n: number) => ({ number: n, title: `PR ${n}`, url: PR(n) });

// A release run that the supervisor claimed, with its release.
async function startRelease(client: Client) {
  const { started, run } = await client.ops.start({ action: "release" });
  expect(started).toBe(true);
  await client.runs.claim({ kind: "ops" });
  const release = (await client.releases.list()).find((r) => r.runId === run.id)!;
  return { run, release };
}

// The supervisor reports the end, and the run ends, so that the next ops run can start.
async function endRelease(client: Client, runId: string, status: "done" | "failed", sha: string) {
  const release = await client.releases.finish(runId, { status, sha, failedStep: status === "failed" ? "make install" : null, prs: [] });
  await client.runs.update(runId, { status });
  return release;
}

describe("releases", () => {
  it("POST /ops with release makes the run and its running release in one write", async () => {
    const { call, client } = await setup();
    const res = await call("POST", "/ops", { action: "release" });
    expect(res.status).toBe(201);
    const run = Run.parse(res.body);
    expect(run).toMatchObject({ kind: "ops", opsAction: "release", status: "queued", issue: null });
    const list = await client.releases.list();
    expect(list).toEqual([
      {
        id: expect.any(String),
        runId: run.id,
        status: "running",
        sha: null,
        prevSha: null,
        failedStep: null,
        prs: [],
        startedAt: run.createdAt,
        finishedAt: null,
      },
    ]);
    expect(Release.parse(list[0])).toEqual(list[0]);
    expect(list[0]).not.toHaveProperty("seq");
    expect(await client.releases.get(list[0]!.id)).toEqual(list[0]);
  });

  it("makes no release for another ops action", async () => {
    const { client } = await setup();
    await client.ops.start({ action: "pull" });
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
    const { run: active } = await client.ops.start({ action: "up" });
    const res = await call("POST", "/ops", { action: "release" });
    expect(res.status).toBe(409);
    expect(Run.parse(res.body).id).toBe(active.id);
    expect(await client.releases.list()).toEqual([]);
    expect((await client.runs.list()).map((r) => r.id)).toEqual([active.id]);
  });

  it("PUT /runs/:id/release ends the release: status, sha, failedStep, prs and finishedAt", async () => {
    const { client } = await setup();
    const { run, release } = await startRelease(client);
    const before = Date.now();
    const done = await client.releases.finish(run.id, { status: "failed", sha: SHA2, failedStep: "make up", prs: [pr(7)] });
    expect(done).toEqual({
      ...release,
      status: "failed",
      sha: SHA2,
      failedStep: "make up",
      prs: [{ ...pr(7), issue: null }],
      finishedAt: expect.any(String),
    });
    expect(Date.parse(done.finishedAt!)).toBeGreaterThanOrEqual(before - 1000);
    expect(await client.releases.get(release.id)).toEqual(done);
  });

  it("fills the issue of each PR from the newest watch with its PR URL, and null without one", async () => {
    const { client } = await setup();
    const { watch: old } = await client.watches.create({ issue: "WT-1" });
    await client.watches.setPr(old.id, { prUrl: PR(5) });
    const { watch: newer } = await client.watches.create({ issue: "WT-2" });
    await client.watches.setPr(newer.id, { prUrl: PR(5) });
    const { watch: other } = await client.watches.create({ issue: "WT-3" });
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
    const { run: pull } = await client.ops.start({ action: "pull" });
    await client.runs.update(pull.id, { status: "done" });
    const { run: dev } = await client.watches.create({ issue: "WT-1" });
    for (const id of [pull.id, dev.id, "no-such-run"]) {
      expect((await call("PUT", `/runs/${id}/release`, body)).status, id).toBe(404);
    }
  });

  it("gives 409 on a release that is already done or failed, and keeps it", async () => {
    const { call, client } = await setup();
    for (const status of ["done", "failed"] as const) {
      const { run } = await startRelease(client);
      const ended = await endRelease(client, run.id, status, SHA1);
      const res = await call("PUT", `/runs/${run.id}/release`, { status: "done", sha: SHA2, failedStep: null, prs: [pr(1)] });
      expect(res, status).toEqual({ status: 409, body: { error: `the release is ${status}` } });
      expect(await client.releases.get(ended.id)).toEqual(ended);
    }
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
    ]) {
      expect((await call("PUT", `/runs/${run.id}/release`, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await client.releases.get(release.id)).toEqual(release);
  });

  it("gives 404 for an unknown release", async () => {
    const { call } = await setup();
    expect(await call("GET", "/releases/nope")).toEqual({ status: 404, body: { error: "release not found" } });
  });
});
