import { type ChangeEvent, type ChangeTopic, isChangeTopic } from "@watchtower/contract";

// An event of the stream of GET /events. ready: a new connection, so changes before it can be missed. lost: the
// connection after a ready ended, so changes until the next ready can be missed.
export type StreamEvent = { kind: "ready" } | { kind: "lost" } | { kind: "change"; topic: ChangeTopic };

// Reads the changes of the store until the signal aborts, and calls onEvent for each one.
export type ChangeStream = (onEvent: (event: StreamEvent) => void, signal: AbortSignal) => Promise<void>;

export type SseChangesOptions = {
  baseUrl: string;
  token?: string;
  fetch?: typeof fetch;
  // The wait before the next connect after a failure. Each failure in a row doubles it, up to maxRetryMs.
  retryMs?: number;
  maxRetryMs?: number;
  // The api sends a ping every 15 s. A connection with no bytes for this long is dead: the runner connects again.
  idleMs?: number;
  log?: (message: string) => void;
};

// The stream of GET /events of the api, over fetch: Node has no EventSource. After each drop it connects again.
export function sseChanges({
  baseUrl,
  token,
  fetch: doFetch = fetch,
  retryMs = 1000,
  maxRetryMs = 30_000,
  idleMs = 45_000,
  log = console.error,
}: SseChangesOptions): ChangeStream {
  const url = `${baseUrl.replace(/\/$/, "")}/events`;
  const headers: Record<string, string> = { accept: "text/event-stream" };
  if (token) headers.authorization = `Bearer ${token}`;

  return async (onEvent, signal) => {
    let wait = retryMs;
    while (!signal.aborted) {
      let live = false;
      try {
        await connect(onEvent, signal, () => ((wait = retryMs), (live = true)));
        if (signal.aborted) return;
        throw new Error("the stream ended");
      } catch (err) {
        if (signal.aborted) return;
        log(`events: ${err instanceof Error ? err.message : String(err)}. Connecting again in ${wait} ms.`);
      }
      if (live) onEvent({ kind: "lost" });
      await pause(wait, signal);
      wait = Math.min(wait * 2, maxRetryMs);
    }
  };

  // One connection. It returns when the stream ends, and throws when it fails or goes idle.
  async function connect(onEvent: (event: StreamEvent) => void, signal: AbortSignal, onReady: () => void) {
    const connection = new AbortController();
    const abort = () => connection.abort();
    signal.addEventListener("abort", abort, { once: true });
    let idle: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        timedOut = true;
        connection.abort();
      }, idleMs);
    };
    try {
      arm();
      const res = await doFetch(url, { headers, signal: connection.signal });
      if (!res.ok || !res.body) throw new Error(`GET /events: HTTP ${res.status}`);
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      // An abort ends the read also when the body does not follow the signal of the fetch.
      connection.signal.addEventListener("abort", () => void reader.cancel().catch(() => {}), { once: true });
      let buffer = "";
      for (;;) {
        const { value, done } = connection.signal.aborted ? { value: "", done: true } : await reader.read();
        if (done) {
          if (timedOut) throw new Error(`no data for ${idleMs} ms`);
          return;
        }
        arm();
        buffer += value;
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop()!;
        for (const block of blocks) {
          const event = parse(block);
          if (event?.kind === "ready") onReady();
          if (event) onEvent(event);
        }
      }
    } catch (err) {
      if (timedOut) throw new Error(`no data for ${idleMs} ms`);
      throw err;
    } finally {
      clearTimeout(idle);
      signal.removeEventListener("abort", abort);
      connection.abort();
    }
  }
}

// An event of a block of the stream, or null for a comment, another event or a change that does not parse.
function parse(block: string): StreamEvent | null {
  let type = "message";
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") type = value;
    if (field === "data") data.push(value);
  }
  if (type === "ready") return { kind: "ready" };
  if (type !== "change") return null;
  try {
    const { topic } = JSON.parse(data.join("\n")) as ChangeEvent;
    return isChangeTopic(topic) ? { kind: "change", topic } : null;
  } catch {
    return null;
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}
