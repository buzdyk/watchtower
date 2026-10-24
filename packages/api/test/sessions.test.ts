import { describe, expect, it } from "vitest";
import { sessionInput, setup } from "./helpers.ts";

describe("auth", () => {
  it("serves /health without a token", async () => {
    const { call } = setup();
    expect(await call("GET", "/health", undefined, null)).toEqual({ status: 200, body: { ok: true } });
  });

  it("rejects a missing or wrong token", async () => {
    const { call } = setup();
    expect((await call("GET", "/sessions", undefined, null)).status).toBe(401);
    const wrong = await call("GET", "/sessions", undefined, "nope");
    expect(wrong).toEqual({ status: 401, body: { error: "unauthorized" } });
  });

  it("accepts every request when no token is set", async () => {
    const { call } = setup({ token: "" });
    expect((await call("GET", "/sessions", undefined, null)).status).toBe(200);
    expect((await call("GET", "/sessions", undefined, "anything")).status).toBe(200);
  });

  it("answers unknown routes with 404 for an authed caller", async () => {
    const { call } = setup();
    expect(await call("GET", "/nothing")).toEqual({ status: 404, body: { error: "not found" } });
  });
});

describe("sessions", () => {
  it("creates a running session with defaults", async () => {
    const { call } = setup();
    const { status, body } = await call("POST", "/sessions", sessionInput);
    expect(status).toBe(201);
    expect(body).toMatchObject({
      issue: "WT-1",
      kind: "implementation",
      status: "running",
      worktree: null,
      summary: null,
      sdkSessionId: null,
    });
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.lastHeartbeatAt).toBe(body.createdAt);
  });

  it("creates a session without an issue, for a watch without an issue", async () => {
    const { client } = setup();
    const session = await client.sessions.create({ issue: null, kind: "scoping" });
    expect(session.issue).toBeNull();
    expect(await client.sessions.get(session.id)).toEqual(session);
  });

  it("returns 400 with issues for an invalid body", async () => {
    const { call } = setup();
    const { status, body } = await call("POST", "/sessions", { issue: "nope", kind: "x" });
    expect(status).toBe(400);
    expect(body.error).toBe("validation failed");
    expect(body.issues.map((i: { path: string }) => i.path).sort()).toEqual(["issue", "kind"]);
  });

  it("returns 400 for invalid JSON", async () => {
    const { call } = setup();
    expect(await call("POST", "/sessions", "{not json")).toEqual({
      status: 400,
      body: { error: "invalid JSON" },
    });
  });

  it("lists newest first and filters by status and issue", async () => {
    const { call } = setup();
    const first = (await call("POST", "/sessions", sessionInput)).body;
    const second = (await call("POST", "/sessions", { ...sessionInput, issue: "WT-2" })).body;
    await call("PATCH", `/sessions/${first.id}`, { status: "done" });

    const all = (await call("GET", "/sessions")).body;
    expect(all.map((s: { id: string }) => s.id)).toEqual([second.id, first.id]);
    const done = (await call("GET", "/sessions?status=done")).body;
    expect(done.map((s: { id: string }) => s.id)).toEqual([first.id]);
    expect((await call("GET", "/sessions?status=bogus")).status).toBe(400);
    const ofIssue = (await call("GET", "/sessions?issue=WT-2")).body;
    expect(ofIssue.map((s: { id: string }) => s.id)).toEqual([second.id]);
    expect((await call("GET", "/sessions?issue=WT-2&status=done")).body).toEqual([]);
    expect((await call("GET", "/sessions?issue=wt2")).status).toBe(400);
  });

  it("gets, patches and heartbeats a session", async () => {
    const { call } = setup();
    const created = (await call("POST", "/sessions", sessionInput)).body;
    expect((await call("GET", `/sessions/${created.id}`)).body).toEqual(created);

    const patched = await call("PATCH", `/sessions/${created.id}`, {
      summary: "Writing tests",
      sdkSessionId: "sdk-1",
    });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ summary: "Writing tests", sdkSessionId: "sdk-1", status: "running" });
    expect(patched.body.updatedAt >= created.updatedAt).toBe(true);

    const beat = (await call("POST", `/sessions/${created.id}/heartbeat`)).body;
    expect(beat.lastHeartbeatAt >= created.lastHeartbeatAt).toBe(true);
    expect(beat.updatedAt).toBe(beat.lastHeartbeatAt);
    expect(beat.summary).toBe("Writing tests");
  });

  it("returns 404 for an unknown session", async () => {
    const { call } = setup();
    expect((await call("GET", "/sessions/missing")).status).toBe(404);
    expect((await call("PATCH", "/sessions/missing", { summary: "x" })).status).toBe(404);
    expect(await call("POST", "/sessions/missing/heartbeat")).toEqual({
      status: 404,
      body: { error: "session not found" },
    });
  });

  it("adds messages and lists them oldest first", async () => {
    const { call } = setup();
    const session = (await call("POST", "/sessions", sessionInput)).body;
    const first = await call("POST", `/sessions/${session.id}/messages`, { text: "Reading the spec." });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ sessionId: session.id, text: "Reading the spec." });
    await call("POST", `/sessions/${session.id}/messages`, { text: "Writing tests." });

    const texts = (await call("GET", `/sessions/${session.id}/messages`)).body.map(
      (m: { text: string }) => m.text,
    );
    expect(texts).toEqual(["Reading the spec.", "Writing tests."]);
  });

  it("rejects an empty message and a message for an unknown session", async () => {
    const { call } = setup();
    const session = (await call("POST", "/sessions", sessionInput)).body;
    expect((await call("POST", `/sessions/${session.id}/messages`, { text: "  " })).status).toBe(400);
    expect((await call("POST", "/sessions/missing/messages", { text: "x" })).status).toBe(404);
    expect((await call("GET", "/sessions/missing/messages")).status).toBe(404);
  });
});
