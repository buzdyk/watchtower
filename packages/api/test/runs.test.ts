import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@watchtower/contract";
import { runInput, sessionInput, setup } from "./helpers.ts";

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

describe("runs", () => {
  it("creates a queued run with defaults", async () => {
    const { call, client } = setup();
    const { status, body } = await call("POST", "/runs", runInput);
    expect(status).toBe(201);
    expect(body).toMatchObject({
      issue: "WT-1",
      kind: null,
      mode: null,
      status: "queued",
      sessionId: null,
      worktree: null,
      branch: null,
      prUrl: null,
      error: null,
      claimedAt: null,
    });
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.updatedAt).toBe(body.createdAt);

    const run = await client.runs.create({ issue: "WT-2", kind: "scoping", mode: "interactive" });
    expect(run).toMatchObject({ kind: "scoping", mode: "interactive" });
  });

  it("returns 400 with issues for an invalid body", async () => {
    const { call } = setup();
    const { status, body } = await call("POST", "/runs", { issue: "nope", kind: "review", mode: "x" });
    expect(status).toBe(400);
    expect(body.issues.map((i: { path: string }) => i.path).sort()).toEqual(["issue", "kind", "mode"]);
  });

  it("lists newest first, filters by issue and gets one run", async () => {
    const { client } = setup();
    const first = await client.runs.create({ issue: "WT-1" });
    const second = await client.runs.create({ issue: "WT-2" });
    expect((await client.runs.list()).map((r) => r.id)).toEqual([second.id, first.id]);
    expect((await client.runs.list({ issue: "WT-2" })).map((r) => r.id)).toEqual([second.id]);
    expect(await client.runs.get(first.id)).toEqual(first);
  });

  it("returns 404 for an unknown run", async () => {
    const { client } = setup();
    expect(await errorOf(client.runs.get("missing"))).toMatchObject({
      status: 404,
      body: { error: "run not found" },
    });
    expect(await errorOf(client.runs.update("missing", { status: "done" }))).toMatchObject({
      status: 404,
    });
  });

  it("allows one queued or running run per issue", async () => {
    const { client } = setup();
    const run = await client.runs.create({ issue: "WT-1" });

    const queued = await errorOf(client.runs.create({ issue: "WT-1" }));
    expect(queued).toBeInstanceOf(ApiRequestError);
    expect(queued).toMatchObject({
      status: 409,
      body: { error: "issue WT-1 already has a queued or running run" },
    });

    await client.runs.claim();
    expect(await errorOf(client.runs.create({ issue: "WT-1" }))).toMatchObject({ status: 409 });
    expect((await client.runs.create({ issue: "WT-2" })).status).toBe("queued");

    await client.runs.update(run.id, { status: "failed", error: "worktree exists" });
    const retry = await client.runs.create({ issue: "WT-1" });
    expect(retry.status).toBe("queued");

    // A failed run cannot go back to queued while the retry is queued.
    expect(await errorOf(client.runs.update(run.id, { status: "queued" }))).toMatchObject({
      status: 409,
    });
  });

  it("claims the oldest queued run and returns 204 when none is queued", async () => {
    const { call, client } = setup();
    expect(await call("POST", "/runs/claim")).toEqual({ status: 204, body: null });
    expect(await client.runs.claim()).toBeNull();

    const first = await client.runs.create({ issue: "WT-1" });
    await client.runs.create({ issue: "WT-2" });
    const claimed = await client.runs.claim();
    expect(claimed).toMatchObject({ id: first.id, status: "running" });
    expect(claimed?.claimedAt).toBe(claimed?.updatedAt);
  });

  it("gives two claims at the same time different runs", async () => {
    const { client } = setup();
    const a = await client.runs.create({ issue: "WT-1" });
    const b = await client.runs.create({ issue: "WT-2" });

    const claims = await Promise.all([client.runs.claim(), client.runs.claim(), client.runs.claim()]);
    const ids = claims.map((r) => r?.id ?? null);
    expect(ids.filter((id) => id !== null).sort()).toEqual([a.id, b.id].sort());
    expect(ids.filter((id) => id === null)).toHaveLength(1);
    expect((await client.runs.list()).every((r) => r.status === "running")).toBe(true);
  });

  it("updates the session, worktree, branch, PR URL and status", async () => {
    const { client } = setup();
    const run = await client.runs.create({ issue: "WT-1" });
    await client.runs.claim();
    const session = await client.sessions.create(sessionInput);

    const updated = await client.runs.update(run.id, {
      sessionId: session.id,
      worktree: ".worktrees/wt-1",
      branch: "wt-1-build-it",
    });
    expect(updated).toMatchObject({
      status: "running",
      sessionId: session.id,
      worktree: ".worktrees/wt-1",
      branch: "wt-1-build-it",
    });
    expect(updated.updatedAt >= run.updatedAt).toBe(true);

    const done = await client.runs.update(run.id, {
      status: "done",
      prUrl: "https://github.com/buzdyk/rental-ledger/pull/9",
    });
    expect(done).toMatchObject({ status: "done", prUrl: "https://github.com/buzdyk/rental-ledger/pull/9" });
    expect(done.branch).toBe("wt-1-build-it");
  });

  it("sets the mode that the runner picks", async () => {
    const { client } = setup();
    const run = await client.runs.create({ issue: "WT-1" });
    expect(run.mode).toBeNull();
    const updated = await client.runs.update(run.id, { mode: "interactive" });
    expect(updated.mode).toBe("interactive");
    expect((await client.runs.get(run.id)).mode).toBe("interactive");
  });

  it("rejects an unknown session and an invalid update", async () => {
    const { call, client } = setup();
    const run = await client.runs.create({ issue: "WT-1" });
    expect(await errorOf(client.runs.update(run.id, { sessionId: "missing" }))).toMatchObject({
      status: 404,
      body: { error: "session not found" },
    });
    const invalid = await call("PATCH", `/runs/${run.id}`, { status: "paused", prUrl: "not a url" });
    expect(invalid.status).toBe(400);
    expect(invalid.body.issues.map((i: { path: string }) => i.path).sort()).toEqual(["prUrl", "status"]);
  });
});
