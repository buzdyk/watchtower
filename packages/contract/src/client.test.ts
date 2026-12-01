import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError, ApiTimeoutError, type Client, createClient, DEFAULT_TIMEOUT_MS, UnreadableBodyError, UnreadableRunError } from "./client.ts";
import { CreateActivity } from "./schemas.ts";

const run = {
  id: "run1",
  watchId: "w1",
  chatId: null,
  issue: "WT-12",
  kind: "scoping",
  prompt: "",
  status: "running",
  worktree: null,
  branch: null,
  prUrl: null,
  baseSha: null,
  base: null,
  stack: null,
  opsAction: null,
  summary: null,
  opsFollowUp: null,
  heldBy: [],
  heldByPaths: [],
  waitsForCheck: null,
  fromSighting: false,
  stoppedAt: null,
  bundleVersionId: null,
  bundleVersion: null,
  settingsVersionId: null,
  settingsVersion: null,
  handoffShape: null,
  handoffOutcome: null,
  handedBack: false,
  handBack: null,
  usage: null,
  forcedAt: null,
  exchangeHead: null,
  error: null,
  chatBefore: null,
  sdkSessionId: null,
  cwd: null,
  lastHeartbeatAt: null,
  createdAt: "2026-10-26T10:00:00.000Z",
  updatedAt: "2026-10-26T10:05:00.000Z",
  statusAt: "2026-10-26T10:00:00.000Z",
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
    expect(await client(200, run).api.runs.claim({ team: "WT" })).toEqual(run);
  });

  it("claims without a kind for the runner, and with kind=ops for the supervisor", async () => {
    const runner = client(204);
    await runner.api.runs.claim({ team: "WT" });
    expect(runner.fetch.mock.calls[0]![0]).toBe("http://api/runs/claim?team=WT");
    const supervisor = client(200, { ...run, kind: "ops", opsAction: "up" });
    expect(await supervisor.api.runs.claim({ kind: "ops", team: "WT" })).toMatchObject({ kind: "ops", opsAction: "up" });
    expect(supervisor.fetch.mock.calls[0]![0]).toBe("http://api/runs/claim?kind=ops&team=WT");
    const forced = client(204);
    await forced.api.runs.claim({ runner: "6f1c2a52-0d5e-4a43-9b8e-3c1d7f0a2b11", team: "WT", forced: true });
    expect(forced.fetch.mock.calls[0]![0]).toBe("http://api/runs/claim?runner=6f1c2a52-0d5e-4a43-9b8e-3c1d7f0a2b11&team=WT&forced=true");
    const chat = client(204);
    await chat.api.runs.claim({ runner: "6f1c2a52-0d5e-4a43-9b8e-3c1d7f0a2b11", team: "WT", chat: true });
    expect(chat.fetch.mock.calls[0]![0]).toBe("http://api/runs/claim?runner=6f1c2a52-0d5e-4a43-9b8e-3c1d7f0a2b11&team=WT&chat=true");
  });

  it("parses statusAt, and a run without a statusAt that is a time does not parse", async () => {
    expect(await client(200, run).api.runs.claim({ team: "WT" })).toMatchObject({ statusAt: "2026-10-26T10:00:00.000Z" });
    const { statusAt: _, ...noStatusAt } = run;
    for (const body of [noStatusAt, { ...run, statusAt: null }, { ...run, statusAt: "soon" }]) {
      const err = await client(200, body).api.runs.claim({ team: "WT" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnreadableRunError);
    }
  });

  it("returns null when no run is queued", async () => {
    expect(await client(204).api.runs.claim({ team: "WT" })).toBeNull();
  });

  it("throws UnreadableRunError with the raw ID when the run does not parse", async () => {
    const err = await client(200, { ...run, kind: "deploy" }).api.runs.claim({ team: "WT" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnreadableRunError);
    expect((err as UnreadableRunError).runId).toBe("run1");
    expect((err as UnreadableRunError).raw).toMatchObject({ kind: "deploy" });
  });

  it.each([{ ...run, id: 7 }, { ...run, id: undefined }, "run1"])(
    "throws UnreadableRunError without an ID for %j",
    async (body) => {
      const err = await client(200, body).api.runs.claim({ team: "WT" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnreadableRunError);
      expect((err as UnreadableRunError).runId).toBeNull();
    },
  );

  it("throws UnreadableRunError with the parse error for a JSON null body", async () => {
    const err = await client(200, null).api.runs.claim({ team: "WT" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnreadableRunError);
    expect((err as UnreadableRunError).raw).toBeNull();
    expect((err as UnreadableRunError).message).toMatch(/^The run without an ID does not parse: /);
  });

  it("throws UnreadableBodyError for a 200 whose body is cut off", async () => {
    const err = await textClient(200, '{"id":"run1","watchId":"w').api.runs.claim({ team: "WT" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnreadableBodyError);
    expect((err as UnreadableBodyError).status).toBe(200);
    expect((err as UnreadableBodyError).cause).toBeInstanceOf(SyntaxError);
  });
});

// A client whose fetch answers with the raw text as the body.
function textClient(status: number, text: string) {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(text, { status }));
  return { fetch, api: createClient({ baseUrl: "http://api", fetch: fetch as unknown as typeof globalThis.fetch }) };
}

describe("a 2xx body that is not JSON", () => {
  it.each([
    ["cut off", '{"watch":{"id":"w1"'],
    ["HTML", "<html>OK</html>"],
    ["empty", ""],
  ])("throws UnreadableBodyError for a body that is %s", async (_what, text) => {
    const err = await textClient(201, text)
      .api.watches.create({ prompt: "Look into it", issue: "WT-12" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnreadableBodyError);
    expect((err as UnreadableBodyError).name).toBe("UnreadableBodyError");
    expect((err as UnreadableBodyError).status).toBe(201);
    expect((err as UnreadableBodyError).cause).toBeInstanceOf(SyntaxError);
    expect((err as UnreadableBodyError).message).toMatch(/^The API answered 201 with a body that the client cannot read as JSON: /);
  });

  // A real server that sends part of the body and then closes the socket. The fetch of Node stops the read with a TypeError.
  it("throws UnreadableBodyError for a real 200 whose socket closes in the body", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "200" });
      res.write('{"id":"run1","watchId":"w', () => res.socket?.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const api = createClient({ baseUrl: `http://127.0.0.1:${port}`, fetch: globalThis.fetch });
      const err = await api.runs.claim({ team: "WT" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnreadableBodyError);
      expect((err as UnreadableBodyError).status).toBe(200);
      expect((err as UnreadableBodyError).cause).toBeInstanceOf(TypeError);
      expect((err as UnreadableBodyError).message).toMatch(/^The API answered 200 with a body that the client cannot read as JSON: /);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("runs.listReadable", () => {
  const run2 = { ...run, id: "run2", issue: "WT-13" };

  it("gives back all the runs in the order of the api when all parse", async () => {
    const { fetch, api } = client(200, [run2, run]);
    expect(await api.runs.listReadable({ status: "running" })).toEqual({ runs: [run2, run], unreadable: [] });
    expect(fetch.mock.calls[0]![0]).toBe("http://api/runs?status=running");
  });

  it("puts a run that does not parse in unreadable, with its raw ID, and keeps the other runs", async () => {
    const { runs, unreadable } = await client(200, [run2, { ...run, kind: "deploy" }, { kind: "deploy" }]).api.runs.listReadable();
    expect(runs).toEqual([run2]);
    expect(unreadable.map((e) => e.runId)).toEqual(["run1", null]);
    expect(unreadable[0]).toBeInstanceOf(UnreadableRunError);
    expect(unreadable[0]!.raw).toMatchObject({ kind: "deploy" });
    expect(unreadable[0]!.message).toMatch(/^The run run1 does not parse: /);
  });
});

describe("runs.get", () => {
  it("returns the run", async () => {
    expect(await client(200, run).api.runs.get("run1")).toEqual(run);
  });

  it("throws UnreadableRunError with the run ID when the body does not parse", async () => {
    const err = await client(200, { ...run, kind: "deploy" }).api.runs.get("run1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnreadableRunError);
    expect((err as UnreadableRunError).runId).toBe("run1");
    expect((err as UnreadableRunError).message).toMatch(/^The run run1 does not parse: /);
  });
});

describe("runs.update and runs.interrupt", () => {
  it("return the run", async () => {
    expect(await client(200, run).api.runs.update("run1", { status: "done" })).toEqual(run);
    expect(await client(200, run).api.runs.interrupt("run1", "stopped")).toEqual(run);
  });

  it("throw UnreadableRunError with the run ID for a 2xx run of an unknown kind (WT-840)", async () => {
    const body = { ...run, kind: "deploy", status: "done" };
    for (const call of [(api: Client) => api.runs.update("run1", { status: "done" }), (api: Client) => api.runs.interrupt("run1", "stopped")]) {
      const err = await call(client(200, body).api).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnreadableRunError);
      expect((err as UnreadableRunError).runId).toBe("run1");
      expect((err as UnreadableRunError).raw).toMatchObject({ kind: "deploy" });
    }
  });

  it("throw ApiRequestError for a 409", async () => {
    const err = await client(409, { error: "the run is stopped" }).api.runs.update("run1", { status: "done" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect((err as ApiRequestError).status).toBe(409);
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

  it("does not read the body, so a 200 whose body is not JSON fails the run", async () => {
    await expect(textClient(200, '{"id":"run1","st').api.runs.failUnreadable("run1", "no kind")).resolves.toBeUndefined();
  });

  it("throws ApiRequestError for a 404", async () => {
    const err = await client(404, { error: "run run1 not found" }).api.runs.failUnreadable("run1", "no kind").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect((err as ApiRequestError).status).toBe(404);
  });
});

describe("watches.create", () => {
  const started = {
    watch: { id: "w1", issue: "WT-12", team: "WT", createdAt: run.createdAt, doneAt: null, prUrl: null, prOpenedAt: null, prMergedAt: null, mergeDoneAt: null, mergeVerdict: null, startedBy: null, startedVia: null, fullHandoff: false, testPr: false },
    run: { ...run, status: "queued", claimedAt: null },
  };
  const input = { prompt: "Look into it", issue: "WT-12" };

  // A fetch that answers after delayMs, or never when delayMs is null. It stops like a real fetch when the signal aborts.
  function slowClient(delayMs: number | null, timeoutMs?: number) {
    const fetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const timer = delayMs === null ? undefined : setTimeout(() => resolve(Response.json(started)), delayMs);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(init.signal!.reason);
          });
        }),
    );
    return { fetch, api: createClient({ baseUrl: "http://api", fetch: fetch as unknown as typeof globalThis.fetch, timeoutMs }) };
  }

  it("sends a signal without timeoutMs", async () => {
    const { fetch, api } = client(201, started);
    expect(await api.watches.create(input)).toEqual(started);
    expect(fetch.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("stops the request after DEFAULT_TIMEOUT_MS when the call and the client have no timeoutMs", async () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(30_000);
    // The real wait is 30 s, so the signal of DEFAULT_TIMEOUT_MS aborts after 1 ms here.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("x", "TimeoutError")), 1);
      return controller.signal;
    });
    try {
      const { api } = slowClient(null);
      const err = await api.watches.create(input).catch((e: unknown) => e);
      expect(timeout).toHaveBeenCalledWith(DEFAULT_TIMEOUT_MS);
      expect(err).toBeInstanceOf(ApiTimeoutError);
      expect((err as ApiTimeoutError).timeoutMs).toBe(30_000);
      expect((err as ApiTimeoutError).message).toBe("the API did not answer in 30 s");
    } finally {
      timeout.mockRestore();
    }
  });

  it("stops the request after the timeoutMs of the client when the call has no timeoutMs", async () => {
    const { fetch, api } = slowClient(null, 20);
    const err = await api.watches.create(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiTimeoutError);
    expect((err as ApiTimeoutError).timeoutMs).toBe(20);
    expect(fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  });

  it("uses the timeoutMs of the call, not the timeoutMs of the client", async () => {
    const short = slowClient(null, 60_000);
    const err = await short.api.watches.create(input, { timeoutMs: 20 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiTimeoutError);
    expect((err as ApiTimeoutError).timeoutMs).toBe(20);
    const long = slowClient(40, 20);
    expect(await long.api.watches.create(input, { timeoutMs: 1000 })).toEqual(started);
  });

  it("returns the started watch when the API answers within timeoutMs", async () => {
    const { fetch, api } = slowClient(5);
    expect(await api.watches.create(input, { timeoutMs: 1000 })).toEqual(started);
    expect(fetch.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("stops the fetch and throws ApiTimeoutError when the API does not answer within timeoutMs", async () => {
    const { fetch, api } = slowClient(null);
    const err = await api.watches.create(input, { timeoutMs: 20 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiTimeoutError);
    expect((err as ApiTimeoutError).message).toBe("the API did not answer in 0.02 s");
    expect(fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  });

  it("throws ApiTimeoutError when the body stops halfway", async () => {
    // A fetch that sends the headers and the start of the body, then stops. The body fails when the signal aborts.
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"watch":'));
          init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason));
        },
      });
      return new Response(stream, { status: 201 });
    });
    const api = createClient({ baseUrl: "http://api", fetch: fetch as unknown as typeof globalThis.fetch });
    const err = await api.watches.create(input, { timeoutMs: 20 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiTimeoutError);
    expect((err as ApiTimeoutError).message).toBe("the API did not answer in 0.02 s");
  });

  it("throws ApiTimeoutError with the timeoutMs of the client when the body stops halfway", async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"watch":'));
          init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason));
        },
      });
      return new Response(stream, { status: 201 });
    });
    const api = createClient({ baseUrl: "http://api", fetch: fetch as unknown as typeof globalThis.fetch, timeoutMs: 20 });
    const err = await api.watches.create(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiTimeoutError);
    expect((err as ApiTimeoutError).timeoutMs).toBe(20);
  });

  it("throws ApiTimeoutError when the fetch stops with an AbortError at the timeout", async () => {
    // Old Safari stops the fetch with an AbortError, not with the TimeoutError of the signal.
    const fetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("The operation was aborted.", "AbortError")),
          );
        }),
    );
    const api = createClient({ baseUrl: "http://api", fetch: fetch as unknown as typeof globalThis.fetch });
    const err = await api.watches.create(input, { timeoutMs: 20 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiTimeoutError);
    expect((err as ApiTimeoutError).message).toBe("the API did not answer in 0.02 s");
  });

  it("throws a TimeoutError of the fetch unchanged when the timeout has not stopped the request", async () => {
    const failure = new DOMException("x", "TimeoutError");
    const fetch = vi.fn(async () => {
      throw failure;
    });
    const api = createClient({ baseUrl: "http://api", fetch: fetch as unknown as typeof globalThis.fetch });
    expect(await api.watches.create(input, { timeoutMs: 1000 }).catch((e: unknown) => e)).toBe(failure);
  });

  it("throws ApiRequestError for an error body that is not JSON, also with timeoutMs", async () => {
    const fetch = vi.fn(async () => new Response("<html>Bad gateway</html>", { status: 502 }));
    const api = createClient({ baseUrl: "http://api", fetch: fetch as unknown as typeof globalThis.fetch });
    const err = await api.watches.create(input, { timeoutMs: 1000 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect((err as ApiRequestError).status).toBe(502);
  });

  it("throws the network error unchanged, also with timeoutMs", async () => {
    const failure = new TypeError("fetch failed");
    const fetch = vi.fn(async () => {
      throw failure;
    });
    const api = createClient({ baseUrl: "http://api", fetch: fetch as unknown as typeof globalThis.fetch });
    expect(await api.watches.create(input, { timeoutMs: 1000 }).catch((e: unknown) => e)).toBe(failure);
  });
});

describe("runs.addActivity and runs.addMessage", () => {
  // A fetch that never answers. It stops like a real fetch when the signal aborts.
  const silent = vi.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      }),
  );
  const api = createClient({ baseUrl: "http://api", fetch: silent as unknown as typeof globalThis.fetch });

  it("stops the post and throws ApiTimeoutError when the API does not answer within timeoutMs", async () => {
    const activity = CreateActivity.parse({ kind: "stop", at: run.createdAt });
    const posts = [
      api.runs.addActivity("run1", activity, { timeoutMs: 20 }),
      api.runs.addMessage("run1", { text: "hi" }, { timeoutMs: 20 }),
    ];
    for (const post of posts) expect(await post.catch((e: unknown) => e)).toBeInstanceOf(ApiTimeoutError);
    expect(silent.mock.calls.map(([url]) => url)).toEqual(["http://api/runs/run1/activity", "http://api/runs/run1/messages"]);
  });
});

describe("runs.addUsage and usage.prs", () => {
  const totals = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 4, costUsd: 0.5, queries: 1 };
  const usage = {
    key: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01",
    sessionId: "5d3f0c1e-8a2b-4c7d-9e6f-1a2b3c4d5e6f",
    source: "turn" as const,
    models: {
      "claude-opus-5-5": {
        inputTokens: 1,
        outputTokens: 2,
        cacheReadInputTokens: 3,
        cacheCreationInputTokens: 4,
        costUsd: 0.5,
        costBasis: "list" as const,
      },
    },
    at: run.createdAt,
  };

  it("posts the usage of a query to the run and returns the totals of the run", async () => {
    const { fetch, api } = client(201, totals);
    expect(await api.runs.addUsage("run1", usage)).toEqual(totals);
    const [url, init] = fetch.mock.calls[0]!;
    expect([url, init?.method, JSON.parse(init?.body as string)]).toEqual(["http://api/runs/run1/usage", "POST", usage]);
  });

  it("gets the merged PRs with their totals", async () => {
    const row = { watchId: "w1", issue: "WT-12", prUrl: "https://github.com/o/r/pull/1", mergedAt: run.createdAt, usage: totals };
    const { fetch, api } = client(200, [row]);
    expect(await api.usage.prs()).toEqual([row]);
    expect(fetch.mock.calls.map((c) => [c[0], c[1]?.method])).toEqual([["http://api/usage/prs", "GET"]]);
  });

  it.each([
    ["the merged PRs", (api: Client) => api.usage.prs({ team: "NS" }), "http://api/usage/prs?team=NS"],
    ["the unpublished releases", (api: Client) => api.releases.unpublished({ team: "WT" }), "http://api/releases?unpublished=1&team=WT"],
    ["the waiting checks", (api: Client) => api.checks.waiting({ team: "WT" }), "http://api/checks/waiting?team=WT"],
  ])("gets %s of the team with the team in the query", async (_name, get, url) => {
    const { fetch, api } = client(200, []);
    expect(await get(api)).toEqual([]);
    expect(fetch.mock.calls.map((c) => [c[0], c[1]?.method])).toEqual([[url, "GET"]]);
  });

  it("gets the merged PRs of the metrics with the team and the range in the query", async () => {
    const { fetch, api } = client(200, []);
    expect(await api.metrics.prs({ team: "WT", from: "2026-11-01T00:00:00.000Z" })).toEqual([]);
    expect(fetch.mock.calls.map((c) => [c[0], c[1]?.method])).toEqual([
      ["http://api/metrics/prs?team=WT&from=2026-11-01T00%3A00%3A00.000Z", "GET"],
    ]);
  });

  it("gets the Jev agreement with the team and the range in the query", async () => {
    const { fetch, api } = client(200, { extraction: [], handoff: [] });
    expect(await api.metrics.jev({ team: "WT", to: "2026-11-15T00:00:00.000Z" })).toEqual({ extraction: [], handoff: [] });
    expect(fetch.mock.calls.map((c) => [c[0], c[1]?.method])).toEqual([["http://api/metrics/jev?team=WT&to=2026-11-15T00%3A00%3A00.000Z", "GET"]]);
  });
});

describe("releases.finish and releases.publish", () => {
  // A fetch that never answers. It stops like a real fetch when the signal aborts.
  const silent = vi.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      }),
  );
  const api = createClient({ baseUrl: "http://api", fetch: silent as unknown as typeof globalThis.fetch });

  it("stops the put and throws ApiTimeoutError with the timeoutMs of the call", async () => {
    const puts = [
      api.releases.finish("run1", { status: "failed", sha: "a".repeat(40), failedStep: null, prs: [] }, { timeoutMs: 20 }),
      api.releases.publish("rel1", { tag: null, githubUrl: null, commentedIssues: [], done: false, error: "e" }, { timeoutMs: 20 }),
    ];
    for (const put of puts) {
      const err = await put.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiTimeoutError);
      expect((err as ApiTimeoutError).timeoutMs).toBe(20);
    }
    expect(silent.mock.calls.map(([url]) => url)).toEqual(["http://api/runs/run1/release", "http://api/releases/rel1/publish"]);
  });
});

describe("extractions.list", () => {
  const page = { items: [], next: null };
  const url = (c: ReturnType<typeof client>) => c.fetch.mock.calls[0]![0];

  it("sends the status as a comma list", async () => {
    const c = client(200, page);
    await c.api.extractions.list({ status: ["unfiled", "fixing"], limit: 50 });
    expect(url(c)).toBe("http://api/extractions?limit=50&status=unfiled%2Cfixing");
  });

  it("sends no status for an empty status, so the api gives all statuses and not 400", async () => {
    const c = client(200, page);
    expect(await c.api.extractions.list({ status: [] })).toEqual(page);
    expect(url(c)).toBe("http://api/extractions");
  });
});

describe("feed", () => {
  const url = (c: ReturnType<typeof client>) => c.fetch.mock.calls[0]![0];
  const event = {
    id: "r1-done",
    at: "2026-11-01T10:00:00.000Z",
    actor: "agent",
    via: null,
    kind: "run-done",
    watchId: "w1",
    chatId: null,
    watchTitle: "Sync the issues",
    issue: "WT-1",
    text: "Dev run done in 3 min.",
    detail: null,
    prUrl: null,
    waiting: false,
  };

  it("sends the cursor, the limit and the actor, and parses the page", async () => {
    const c = client(200, { events: [event], next: "abc" });
    expect(await c.api.feed({ before: "xyz", limit: 20, actor: "agent" })).toEqual({ events: [event], next: "abc" });
    expect(url(c)).toBe("http://api/feed?before=xyz&limit=20&actor=agent");
  });

  it("sends no query without params", async () => {
    const c = client(200, { events: [], next: null });
    await c.api.feed();
    expect(url(c)).toBe("http://api/feed");
  });
});

describe("issues.list", () => {
  const url = (c: ReturnType<typeof client>) => c.fetch.mock.calls[0]![0];

  it("sends the keys as a comma list", async () => {
    const c = client(200, []);
    await c.api.issues.list({ keys: ["WT-1", "WT-2"] });
    expect(url(c)).toBe("http://api/issues?keys=WT-1%2CWT-2");
  });

  it("sends no keys for an empty keys, so the api gives all the rows and not 400", async () => {
    const c = client(200, []);
    expect(await c.api.issues.list({ keys: [] })).toEqual([]);
    expect(url(c)).toBe("http://api/issues");
  });
});

describe("watches.list", () => {
  const url = (c: ReturnType<typeof client>) => c.fetch.mock.calls[0]![0];

  it("sends the issues as a comma list", async () => {
    const c = client(200, []);
    await c.api.watches.list({ issues: ["WT-1", "WT-2"] });
    expect(url(c)).toBe("http://api/watches?issues=WT-1%2CWT-2");
  });

  it("sends no issues for an empty issues, so the api gives all the watches and not 400", async () => {
    const c = client(200, []);
    expect(await c.api.watches.list({ issues: [] })).toEqual([]);
    expect(url(c)).toBe("http://api/watches");
  });
});

describe("watches.getReadable", () => {
  const watch = { id: "w1", issue: "WT-12", team: "WT", createdAt: run.createdAt, doneAt: null, prUrl: null, prOpenedAt: null, prMergedAt: null, mergeDoneAt: null, mergeVerdict: null, startedBy: null, startedVia: null, fullHandoff: false, testPr: false, suggestions: [], messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, searches: [], usage: null };

  it("gives a run of an unknown kind in unreadable, and the other runs in watch.runs in their order (WT-840)", async () => {
    const runs = [run, { ...run, id: "run2", kind: "deploy" }, { ...run, id: "run3" }];
    const c = client(200, { ...watch, runs });
    const { watch: read, unreadable } = await c.api.watches.getReadable("w1");
    expect(c.fetch.mock.calls[0]![0]).toBe("http://api/watches/w1");
    expect(read).toEqual({ ...watch, runs: [run, { ...run, id: "run3" }] });
    expect(unreadable).toHaveLength(1);
    expect(unreadable[0]).toBeInstanceOf(UnreadableRunError);
    expect(unreadable[0]!.runId).toBe("run2");
    await expect(client(200, { ...watch, runs }).api.watches.get("w1")).rejects.toThrow();
  });

  it("throws for a field of the watch that does not parse", async () => {
    await expect(client(200, { ...watch, prUrl: 7, runs: [run] }).api.watches.getReadable("w1")).rejects.toThrow();
  });
});

describe("watches.setFullHandoff", () => {
  it("posts the flag to /watches/:id/full-handoff and parses the watch", async () => {
    const watch = { id: "w1", issue: "WT-12", team: "WT", createdAt: run.createdAt, doneAt: null, prUrl: null, prOpenedAt: null, prMergedAt: null, mergeDoneAt: null, mergeVerdict: null, startedBy: null, startedVia: null, fullHandoff: true, testPr: false };
    const c = client(200, watch);
    expect(await c.api.watches.setFullHandoff("w1", { fullHandoff: true })).toEqual(watch);
    const [url, init] = c.fetch.mock.calls[0]!;
    expect(url).toBe("http://api/watches/w1/full-handoff");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ fullHandoff: true });
  });
});

describe("reply rounds", () => {
  const reply = {
    id: "rp1",
    roundId: "rr1",
    threadId: "PRRT_kwDO",
    pr: 7,
    path: "src/a.ts",
    label: "B1",
    triage: "fix",
    body: "Fixed in abc1234.",
    resolve: false,
    dropped: false,
    postedAt: null,
  };
  const round = {
    id: "rr1",
    watchId: "w1",
    runId: "run1",
    repo: "buzdyk/rental-ledger",
    pr: 7,
    headSha: "abc1234abc1234abc1234abc1234abc1234abc12",
    pushSha: "def5678def5678def5678def5678def5678def56",
    status: "draft",
    error: null,
    replies: [reply],
    createdAt: "2026-10-31T10:00:00.000Z",
  };
  const call = (fetch: ReturnType<typeof client>["fetch"]) => {
    const [url, init] = fetch.mock.calls[0]!;
    return { url, method: init?.method, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) };
  };

  it("saves a round of a run", async () => {
    const { fetch, api } = client(201, round);
    const input = { repo: round.repo, pr: 7, headSha: round.headSha, pushSha: round.pushSha, replies: [{ threadId: "PRRT_kwDO", pr: 7, triage: "fix" as const, body: "Fixed." }] };
    expect(await api.runs.saveReplyRound("run1", input)).toEqual(round);
    expect(call(fetch)).toEqual({ url: "http://api/runs/run1/reply-rounds", method: "POST", body: input });
  });

  it("lists the rounds of a watch", async () => {
    const { fetch, api } = client(200, [round]);
    expect(await api.watches.replyRounds("w1")).toEqual([round]);
    expect(call(fetch)).toMatchObject({ url: "http://api/watches/w1/reply-rounds", method: "GET" });
  });

  it("updates a reply", async () => {
    const { fetch, api } = client(200, { ...reply, dropped: true });
    expect(await api.replies.update("rp1", { dropped: true })).toMatchObject({ dropped: true });
    expect(call(fetch)).toEqual({ url: "http://api/replies/rp1", method: "PATCH", body: { dropped: true } });
  });

  it("sends a round", async () => {
    const { fetch, api } = client(200, { ...round, status: "sending" });
    expect(await api.replyRounds.send("rr1")).toMatchObject({ status: "sending" });
    expect(call(fetch)).toMatchObject({ url: "http://api/reply-rounds/rr1/send", method: "POST" });
  });

  it("ends the send of a round", async () => {
    const { fetch, api } = client(200, { ...round, status: "failed", error: "GitHub said 502" });
    const input = { wakeupId: "wk1", status: "failed" as const, error: "GitHub said 502", posted: ["rp1"] };
    expect(await api.replyRounds.finish("rr1", input)).toMatchObject({ status: "failed", error: "GitHub said 502" });
    expect(call(fetch)).toEqual({ url: "http://api/reply-rounds/rr1", method: "PATCH", body: input });
  });

  it("tells that a reply of a round is posted", async () => {
    const { fetch, api } = client(200, { ...reply, postedAt: "2026-10-31T10:05:00.000Z" });
    const input = { wakeupId: "wk1", replyId: "rp1" };
    expect(await api.replyRounds.posted("rr1", input)).toMatchObject({ id: "rp1", postedAt: "2026-10-31T10:05:00.000Z" });
    expect(call(fetch)).toEqual({ url: "http://api/reply-rounds/rr1/posted", method: "POST", body: input });
  });

  it("fails loudly on a round with a status that the contract does not know", async () => {
    await expect(client(200, [{ ...round, status: "lost" }]).api.watches.replyRounds("w1")).rejects.toThrow();
  });
});

describe("wakeups.pending", () => {
  const wakeup = {
    id: "wk1",
    runId: "run1",
    reason: "question-answered",
    refId: "q1",
    then: null,
    dueAt: null,
    createdAt: "2026-10-26T10:00:00.000Z",
  };

  it("skips a wakeup with a reason that it does not know, and keeps the other wakeups", async () => {
    const wk3 = { ...wakeup, id: "wk3", reason: "chat-reply", refId: "m1" };
    const { fetch, api } = client(200, [wakeup, { ...wakeup, id: "wk2", reason: "a-newer-reason" }, wk3]);
    expect(await api.wakeups.pending({ kind: "ops", team: "WT" })).toEqual([wakeup, wk3]);
    expect(fetch.mock.calls[0]![0]).toBe("http://api/wakeups?kind=ops&team=WT");
  });
});

describe("sightings.pendingHints", () => {
  it("sends the team as ?team=, and no query with no team", async () => {
    const { fetch, api } = client(200, []);
    expect(await api.sightings.pendingHints({ team: "NS" })).toEqual([]);
    await api.sightings.pendingHints();
    expect(fetch.mock.calls.map((c) => [c[0], c[1]?.method])).toEqual([
      ["http://api/sightings/hints/pending?team=NS", "GET"],
      ["http://api/sightings/hints/pending", "GET"],
    ]);
  });
});

describe("the team of a route", () => {
  const state = { team: "NS", report: null, lease: null, drain: null, heartbeatAt: null };
  const lease = { runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01", pid: 101 };

  it("sends the team in the query of each route that keeps one state for each team", async () => {
    const { fetch, api } = client(200, state);
    await api.runner.get({ team: "NS" });
    await api.runner.report({ claimStop: null, usageLimit: null }, { team: "NS" });
    const leased = client(200, { ...lease, expiresAt: "2026-10-26T10:00:00.000Z" });
    await leased.api.runner.lease(lease, { team: "NS", timeoutMs: 1_000 });
    const released = client(204);
    await released.api.runner.release({ runner: lease.runner }, { team: "NS" });
    const drain = { opsRunId: null, runner: lease.runner };
    const drained = client(200, { ...drain, since: "2026-10-26T10:00:00.000Z", until: "2026-10-26T10:10:00.000Z" });
    await drained.api.runner.drain(drain, { team: "NS" });
    await released.api.runner.endDrain({ team: "NS" });
    const sent = [...fetch.mock.calls, ...leased.fetch.mock.calls, ...released.fetch.mock.calls, ...drained.fetch.mock.calls];
    expect(sent.map((c) => [c[0], c[1]?.method])).toEqual([
      ["http://api/runner?team=NS", "GET"],
      ["http://api/runner?team=NS", "PUT"],
      ["http://api/runner/lease?team=NS", "PUT"],
      ["http://api/runner/lease?team=NS", "DELETE"],
      ["http://api/runner/drain?team=NS", "DELETE"],
      ["http://api/runner/drain?team=NS", "PUT"],
    ]);

    // The since of the record that the caller wrote goes in the query, so that the API removes only that record.
    const ended = client(204);
    await ended.api.runner.endDrain({ team: "NS", since: "2026-10-26T10:00:00.000Z" });
    await ended.api.runner.endDrain({ team: "WT" });
    expect(ended.fetch.mock.calls.map((c) => [c[0], c[1]?.method])).toEqual([
      ["http://api/runner/drain?team=NS&since=2026-10-26T10%3A00%3A00.000Z", "DELETE"],
      ["http://api/runner/drain?team=WT", "DELETE"],
    ]);

    // The removal gives the record that went, with its stopAt (WT-997). A 204 gives null: no record went, or an older
    // api.
    const gone = { opsRunId: null, runner: lease.runner, since: "2026-10-26T10:00:00.000Z", until: "2026-10-26T10:20:00.000Z" };
    const removed = client(200, { ...gone, stopAt: "2026-10-26T10:01:00.000Z" });
    expect(await removed.api.runner.endDrain({ team: "NS", since: gone.since })).toEqual({ ...gone, stopAt: "2026-10-26T10:01:00.000Z" });
    expect(await client(200, gone).api.runner.endDrain({ team: "NS", since: gone.since })).toEqual({ ...gone, stopAt: null });
    expect(await client(204).api.runner.endDrain({ team: "NS", since: gone.since })).toBeNull();

    // The stop of a person (WT-997): a POST with the since of the record. The parse gives stopAt null to a record of an
    // older api with no stopAt.
    const record = { opsRunId: null, runner: lease.runner, since: "2026-10-26T10:00:00.000Z", until: "2026-10-26T10:20:00.000Z" };
    const stopped = client(200, { ...record, stopAt: "2026-10-26T10:01:00.000Z" });
    expect(await stopped.api.runner.stopDrain({ team: "NS", since: record.since })).toEqual({ ...record, stopAt: "2026-10-26T10:01:00.000Z" });
    expect(stopped.fetch.mock.calls.map((c) => [c[0], c[1]?.method])).toEqual([["http://api/runner/drain/stop?team=NS&since=2026-10-26T10%3A00%3A00.000Z", "POST"]]);
    expect(await client(200, record).api.runner.stopDrain({ team: "WT", since: record.since })).toEqual({ ...record, stopAt: null });

    // Only the url is under test: the client sends the input as it is, and a response that its schema refuses
    // does not change the url.
    const input = {} as never;
    const calls: [(api: Client) => Promise<unknown>, string][] = [
      [(api) => api.checkout.get({ team: "NS" }), "http://api/checkout?team=NS"],
      [(api) => api.checkout.report(input, { team: "NS" }), "http://api/checkout?team=NS"],
      [(api) => api.disk.get({ team: "NS" }), "http://api/disk?team=NS"],
      [(api) => api.disk.report(input, { team: "NS" }), "http://api/disk?team=NS"],
      [(api) => api.stacks.get({ team: "NS" }), "http://api/stacks?team=NS"],
      [(api) => api.stacks.put(input, { team: "NS" }), "http://api/stacks?team=NS"],
      [(api) => api.issues.cursor({ team: "NS" }), "http://api/issues/cursor?team=NS"],
      [(api) => api.issues.synced({ team: "NS" }), "http://api/issues/sync?team=NS"],
      [(api) => api.issues.syncStatus({ team: "NS" }), "http://api/issues/sync?team=NS"],
      [(api) => api.issues.rescoping({ team: "NS" }), "http://api/issues/rescope?team=NS"],
      [(api) => api.issues.setBlockers([], { team: "NS" }), "http://api/issues/blockers?team=NS"],
      // The team filter of the list calls (TeamFilter).
      [(api) => api.sightings.list({ team: "NS" }), "http://api/sightings?team=NS"],
      [(api) => api.questions.list({ team: "NS" }), "http://api/questions?team=NS"],
      [(api) => api.extractions.list({ team: "NS" }), "http://api/extractions?team=NS"],
      [(api) => api.asks.list({ team: "NS" }), "http://api/asks?team=NS"],
      [(api) => api.inProgress.list({ team: "NS" }), "http://api/in-progress?team=NS"],
      [(api) => api.inProgress.list(), "http://api/in-progress"],
      [(api) => api.watches.list({ team: "NS" }), "http://api/watches?team=NS"],
      [(api) => api.done.list({ team: "NS" }), "http://api/done?team=NS"],
      [(api) => api.chats.list({ team: "NS" }), "http://api/chats?team=NS"],
      [(api) => api.releases.list({ team: "NS" }), "http://api/releases?team=NS"],
      [(api) => api.releases.list(), "http://api/releases"],
      [(api) => api.chats.list({ closed: true, team: "NS" }), "http://api/chats?closed=true&team=NS"],
      [(api) => api.feed({ team: "NS" }), "http://api/feed?team=NS"],
      [(api) => api.issues.list({ team: "NS" }), "http://api/issues?team=NS"],
      [(api) => api.checks.waiting({ team: "NS" }), "http://api/checks/waiting?team=NS"],
      [(api) => api.checks.waiting(), "http://api/checks/waiting"],
      [(api) => api.releases.unpublished({ team: "NS" }), "http://api/releases?unpublished=1&team=NS"],
    ];
    for (const [send, url] of calls) {
      const { fetch, api } = client(200, {});
      await send(api).catch(() => undefined);
      expect(fetch.mock.calls[0]![0]).toBe(url);
    }
  });

  it("lists the runners from GET /runners", async () => {
    const { fetch, api } = client(200, [state]);
    expect(await api.runner.list()).toEqual([state]);
    expect(fetch.mock.calls[0]![0]).toBe("http://api/runners");
  });
});
