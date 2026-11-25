import type { ChangeEvent, ChangeTopic } from "@watchtower/contract";
// The file of the events only: the shared worker does not load the schemas of the contract.
import { EVENT_PING_MS } from "@watchtower/contract/events";

// The stream of the store changes, through the proxy of the web app. The proxy adds the token: EventSource
// cannot send a header.
export const EVENTS_URL = "/_api/events";

// An event of GET /events, one change for each table.
export type StreamEvent = { kind: "ready" } | { kind: "lost" } | { kind: "change"; topic: ChangeTopic };

export type Stream = { subscribe(listener: (event: StreamEvent) => void): () => void };

// The wait before a new EventSource, when the browser closed the last one: it does not connect again after
// a response that is not a stream, for example a 502 of the proxy while the api is down.
export const CHANGE_RETRY_MS = 5000;

// The api sends a ping event at each EVENT_PING_MS. A stream with no event for this long is dead, also when
// the browser sees no error: for example, the connection to the proxy stays open after the api stops.
export const STREAM_IDLE_MS = 2 * EVENT_PING_MS;

// One EventSource, open while a listener listens. The browser connects again after a drop, and the api
// then sends ready. An error sends lost. A stream with no event for idleMs also sends lost: the app closes
// it, and opens a new one after retryMs. A ping is not a StreamEvent.
export function eventSourceStream(url: string, { retryMs = CHANGE_RETRY_MS, idleMs = STREAM_IDLE_MS } = {}): Stream {
  const listeners = new Set<(event: StreamEvent) => void>();
  let source: EventSource | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const emit = (event: StreamEvent) => {
    for (const listener of [...listeners]) listener(event);
  };
  // Each event starts the wait again. The wait starts when the EventSource opens, so a stream that sends
  // no ready is also dead after idleMs.
  const watch = (current: EventSource) => {
    clearTimeout(idle);
    idle = setTimeout(() => {
      idle = undefined;
      current.close();
      emit({ kind: "lost" });
      if (source === current) retry = setTimeout(open, retryMs);
    }, idleMs);
  };
  const open = () => {
    retry = undefined;
    const current = new EventSource(url);
    source = current;
    watch(current);
    current.addEventListener("ping", () => watch(current));
    current.addEventListener("ready", () => {
      watch(current);
      emit({ kind: "ready" });
    });
    current.addEventListener("error", () => {
      emit({ kind: "lost" });
      if (current.readyState !== EventSource.CLOSED || source !== current) return;
      clearTimeout(idle);
      idle = undefined;
      retry = setTimeout(open, retryMs);
    });
    current.addEventListener("change", (event) => {
      watch(current);
      let topic: ChangeTopic;
      try {
        topic = (JSON.parse((event as MessageEvent<string>).data) as ChangeEvent).topic;
      } catch {
        return;
      }
      emit({ kind: "change", topic });
    });
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      if (!source) open();
      return () => {
        listeners.delete(listener);
        if (listeners.size || !source) return;
        source.close();
        source = null;
        clearTimeout(retry);
        retry = undefined;
        clearTimeout(idle);
        idle = undefined;
      };
    },
  };
}

// The message of a tab to the shared worker: start when the tab listens, stop when it does not.
export type PortMessage = "start" | "stop";

// The shared worker gives one stream to the ports of all the tabs, open while a port listens. A port that
// starts while the stream is open gets ready at once after ready, and lost at once after an error: its views
// then load, also when a change came before the start. While the first connection opens, the port gets
// nothing until the ready or the lost of the stream.
export function streamHub(stream: Stream) {
  const ports = new Set<MessagePort>();
  let unsubscribe: (() => void) | undefined;
  let ready = false;
  let failed = false;
  const send = (event: StreamEvent) => {
    if (event.kind !== "change") {
      ready = event.kind === "ready";
      failed = event.kind === "lost";
    }
    for (const port of ports) port.postMessage(event);
  };
  const stop = (port: MessagePort) => {
    if (!ports.delete(port) || ports.size || !unsubscribe) return;
    unsubscribe();
    unsubscribe = undefined;
    ready = false;
    failed = false;
  };
  return {
    connect(port: MessagePort) {
      port.onmessage = ({ data }: MessageEvent<PortMessage>) => {
        if (data === "stop") return stop(port);
        if (data !== "start" || ports.has(port)) return;
        ports.add(port);
        if (!unsubscribe) unsubscribe = stream.subscribe(send);
        else if (ready) port.postMessage({ kind: "ready" } satisfies StreamEvent);
        else if (failed) port.postMessage({ kind: "lost" } satisfies StreamEvent);
      };
      // A browser with the close event of MessagePort tells when the tab of a port goes. The tab also sends
      // stop on pagehide.
      port.addEventListener("close", () => stop(port));
    },
  };
}
