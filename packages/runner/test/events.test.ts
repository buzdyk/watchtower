import { afterEach, describe, expect, it, vi } from "vitest";
import { sseChanges, type StreamEvent } from "../src/events.ts";

// One response of GET /events whose body the test writes.
function streamResponse() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  const encoder = new TextEncoder();
  return {
    res: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    write: (text: string) => controller.enqueue(encoder.encode(text)),
    end: () => controller.close(),
  };
}

const stops: AbortController[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop.abort();
  vi.useRealTimers();
});

function start(fetch: typeof globalThis.fetch, options: { idleMs?: number } = {}) {
  const events: StreamEvent[] = [];
  const logs: string[] = [];
  const stop = new AbortController();
  stops.push(stop);
  const running = sseChanges({ baseUrl: "http://api.test/", token: "t", fetch, retryMs: 10, log: (m) => logs.push(m), ...options })(
    (event) => events.push(event),
    stop.signal,
  );
  return { events, logs, stop, running };
}

describe("sseChanges", () => {
  it("reads ready and the changes of the stream, with the token, and skips comments and other events", async () => {
    const stream = streamResponse();
    const fetch = vi.fn(async () => stream.res);
    const { events, stop, running } = start(fetch);
    stream.write("event: ready\ndata: {}\n\n: ping\n\n");
    stream.write('event: change\ndata: {"topic":"runs"}\n\nevent: change\ndata: {"topic":"nope"}\n\n');
    // A block can come in two chunks.
    stream.write('event: change\r\ndata: {"topic":');
    stream.write('"wakeups"}\r\n\r\nevent: other\ndata: {}\n\nevent: change\ndata: not json\n\n');
    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(events).toEqual([{ kind: "ready" }, { kind: "change", topic: "runs" }, { kind: "change", topic: "wakeups" }]);
    expect(fetch).toHaveBeenCalledWith("http://api.test/events", {
      headers: { accept: "text/event-stream", authorization: "Bearer t" },
      signal: expect.any(AbortSignal),
    });
    stop.abort();
    await running;
  });

  it("connects again after the stream ends, and after an error of the api", async () => {
    const first = streamResponse();
    const second = streamResponse();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(first.res)
      .mockResolvedValueOnce(new Response('{"error":"unauthorized"}', { status: 401 }))
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED"))
      .mockResolvedValueOnce(second.res);
    const { events, logs, stop, running } = start(fetch);
    first.write("event: ready\ndata: {}\n\n");
    await vi.waitFor(() => expect(events).toHaveLength(1));
    first.end();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    second.write("event: ready\ndata: {}\n\n");
    // One lost for the end of the first connection. The failures before the second ready had no ready, so they
    // give no lost.
    await vi.waitFor(() => expect(events).toEqual([{ kind: "ready" }, { kind: "lost" }, { kind: "ready" }]));
    expect(logs).toEqual([
      "events: the stream ended. Connecting again in 10 ms.",
      "events: GET /events: HTTP 401. Connecting again in 20 ms.",
      "events: connect ECONNREFUSED. Connecting again in 40 ms.",
    ]);
    stop.abort();
    await running;
  });

  it("waits retryMs again after a drop that follows a ready, also after failures before it", async () => {
    const first = streamResponse();
    const second = streamResponse();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("", { status: 502 }))
      .mockResolvedValueOnce(new Response("", { status: 502 }))
      .mockResolvedValueOnce(first.res)
      .mockResolvedValueOnce(second.res);
    const { events, logs, stop, running } = start(fetch);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    first.write("event: ready\ndata: {}\n\n");
    await vi.waitFor(() => expect(events).toHaveLength(1));
    first.end();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    expect(logs).toEqual([
      "events: GET /events: HTTP 502. Connecting again in 10 ms.",
      "events: GET /events: HTTP 502. Connecting again in 20 ms.",
      "events: the stream ended. Connecting again in 10 ms.",
    ]);
    stop.abort();
    await running;
  });

  // The api sends a ping event every 15 s. It is not a change, but it is data: the connection stays.
  it("skips a ping event, and keeps a connection that sends only pings for more than idleMs", async () => {
    const stream = streamResponse();
    const fetch = vi.fn(async () => stream.res);
    const { events, logs, stop, running } = start(fetch, { idleMs: 50 });
    stream.write("event: ready\ndata: {}\n\n");
    const ping = setInterval(() => stream.write("event: ping\ndata: {}\n\n"), 20);
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
    } finally {
      clearInterval(ping);
    }
    expect(events).toEqual([{ kind: "ready" }]);
    expect(logs).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
    stop.abort();
    await running;
  });

  it("connects again when the stream sends nothing, not even a ping, for idleMs", async () => {
    const first = streamResponse();
    const second = streamResponse();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(first.res).mockResolvedValueOnce(second.res);
    const { logs, stop, running } = start(fetch, { idleMs: 50 });
    first.write(": ping\n\n");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(logs).toEqual(["events: no data for 50 ms. Connecting again in 10 ms."]);
    // The first connection is aborted.
    expect((fetch.mock.calls[0]![1]!.signal as AbortSignal).aborted).toBe(true);
    stop.abort();
    await running;
  });

  it("sends a lost when a connection that sent a ready then sends nothing for idleMs", async () => {
    const first = streamResponse();
    const second = streamResponse();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(first.res).mockResolvedValueOnce(second.res);
    const { events, logs, stop, running } = start(fetch, { idleMs: 50 });
    first.write("event: ready\ndata: {}\n\n");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(events).toEqual([{ kind: "ready" }, { kind: "lost" }]);
    expect(logs).toEqual(["events: no data for 50 ms. Connecting again in 10 ms."]);
    stop.abort();
    await running;
  });

  it("ends without a log and without a lost when the signal aborts", async () => {
    const stream = streamResponse();
    const fetch = vi.fn(async () => stream.res);
    const { events, logs, stop, running } = start(fetch);
    stream.write("event: ready\ndata: {}\n\n");
    await vi.waitFor(() => expect(events).toHaveLength(1));
    stop.abort();
    await running;
    expect(events).toEqual([{ kind: "ready" }]);
    expect(logs).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  // An onEvent that aborts the signal on a lost: the wait before the next connect sees the aborted signal.
  it("ends at once when onEvent aborts the signal on a lost", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const stream = streamResponse();
    const fetch = vi.fn(async () => stream.res);
    const stop = new AbortController();
    let done = false;
    const running = sseChanges({ baseUrl: "http://api.test/", fetch, retryMs: 60_000, log: () => {} })((event) => {
      if (event.kind === "lost") stop.abort();
    }, stop.signal).then(() => (done = true));
    stream.write("event: ready\ndata: {}\n\n");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    stream.end();
    await vi.waitFor(() => expect(stop.signal.aborted).toBe(true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    await running;
  });
});
