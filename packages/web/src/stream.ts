import type { ChangeEvent, ChangeTopic } from "@watchtower/contract";

// The stream of the store changes, through the proxy of the web app. The proxy adds the token: EventSource
// cannot send a header.
export const EVENTS_URL = "/api/events";

// An event of GET /events, one change for each table.
export type StreamEvent = { kind: "ready" } | { kind: "lost" } | { kind: "change"; topic: ChangeTopic };

export type Stream = { subscribe(listener: (event: StreamEvent) => void): () => void };

// The wait before a new EventSource, when the browser closed the last one: it does not connect again after
// a response that is not a stream, for example a 502 of the proxy while the api is down.
export const CHANGE_RETRY_MS = 5000;

// One EventSource, open while a listener listens. The browser connects again after a drop, and the api
// then sends ready. An error sends lost.
export function eventSourceStream(url: string, { retryMs = CHANGE_RETRY_MS } = {}): Stream {
  const listeners = new Set<(event: StreamEvent) => void>();
  let source: EventSource | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const emit = (event: StreamEvent) => {
    for (const listener of [...listeners]) listener(event);
  };
  const open = () => {
    retry = undefined;
    const current = new EventSource(url);
    source = current;
    current.addEventListener("ready", () => emit({ kind: "ready" }));
    current.addEventListener("error", () => {
      emit({ kind: "lost" });
      if (current.readyState === EventSource.CLOSED && source === current) retry = setTimeout(open, retryMs);
    });
    current.addEventListener("change", (event) => {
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
      };
    },
  };
}

// The message of a tab to the shared worker: start when the tab listens, stop when it does not.
export type PortMessage = "start" | "stop";

// The shared worker gives one stream to the ports of all the tabs, open while a port listens. A port that
// starts while the stream is open gets ready at once after ready, and lost at once before ready or after an
// error: its views then load, also when a change came before the start. A tab that shows again from the cache
// of the browser thus gets the sign of a stream that failed while the tab was hidden.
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
