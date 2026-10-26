import { describe, expect, it, vi } from "vitest";
import { createClient, UnreadableRunError } from "./client.ts";

const run = {
  id: "run1",
  watchId: "w1",
  issue: "WT-12",
  kind: "scoping",
  prompt: "",
  status: "running",
  worktree: null,
  branch: null,
  prUrl: null,
  baseSha: null,
  stack: null,
  error: null,
  sdkSessionId: null,
  lastHeartbeatAt: null,
  createdAt: "2026-10-26T10:00:00.000Z",
  updatedAt: "2026-10-26T10:00:00.000Z",
  claimedAt: "2026-10-26T10:00:00.000Z",
};

function client(status: number, body?: unknown) {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
    status === 204 ? new Response(null, { status }) : Response.json(body, { status }),
  );
  return { fetch, api: createClient({ baseUrl: "http://api", fetch: fetch as unknown as typeof globalThis.fetch }) };
}

describe("runs.claim", () => {
  it("returns the claimed run", async () => {
    expect(await client(200, run).api.runs.claim()).toEqual(run);
  });

  it("returns null when no run is queued", async () => {
    expect(await client(204).api.runs.claim()).toBeNull();
  });

  it("throws UnreadableRunError with the raw ID when the run does not parse", async () => {
    const err = await client(200, { ...run, kind: "deploy" }).api.runs.claim().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnreadableRunError);
    expect((err as UnreadableRunError).runId).toBe("run1");
    expect((err as UnreadableRunError).raw).toMatchObject({ kind: "deploy" });
  });

  it.each([{ ...run, id: 7 }, { ...run, id: undefined }, "run1", null])(
    "throws UnreadableRunError without an ID for %j",
    async (body) => {
      const err = await client(200, body).api.runs.claim().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnreadableRunError);
      expect((err as UnreadableRunError).runId).toBeNull();
    },
  );

  it("throws UnreadableRunError without an ID for a 200 whose body is cut off", async () => {
    const fetch = vi.fn(async () => new Response('{"id":"run1","watchId":"w', { status: 200 }));
    const api = createClient({ baseUrl: "http://api", fetch: fetch as unknown as typeof globalThis.fetch });
    const err = await api.runs.claim().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnreadableRunError);
    expect((err as UnreadableRunError).runId).toBeNull();
  });
});

describe("runs.failUnreadable", () => {
  it("fails the run and does not parse the response", async () => {
    const { fetch, api } = client(200, { ...run, kind: "deploy", status: "failed" });
    await api.runs.failUnreadable("run1", "no kind");
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("http://api/runs/run1");
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ status: "failed", error: "no kind" });
  });
});
