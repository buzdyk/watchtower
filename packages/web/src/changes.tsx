import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { ChangeTopic } from "@watchtower/contract";
import { CHANGE_RETRY_MS, EVENTS_URL, eventSourceStream, type PortMessage, type Stream, type StreamEvent } from "./stream.ts";

// What the stream of GET /events tells a view. ready: a new connection, so load all the data again, because
// changes can be missed. lost: the stream failed, so load all the data again, and show the error of a
// load when the api is down. change: the tables that changed since the last signal.
export type ChangeSignal = { kind: "ready" } | { kind: "lost" } | { kind: "change"; topics: ReadonlySet<ChangeTopic> };

export type ChangeSource = { subscribe(listener: (signal: ChangeSignal) => void): () => void };

// The changes that a transaction makes come as one change event for each table. The source waits this
// long after the first one, then sends them all as one signal, so a view loads once for the transaction.
export const CHANGE_BATCH_MS = 50;

// The signals of a stream, open while a view listens. The changes of a transaction come as one signal.
function batchChanges(stream: Stream, batchMs = CHANGE_BATCH_MS): ChangeSource {
  const listeners = new Set<(signal: ChangeSignal) => void>();
  let unsubscribe: (() => void) | undefined;
  let pending = new Set<ChangeTopic>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const emit = (signal: ChangeSignal) => {
    for (const listener of [...listeners]) listener(signal);
  };
  const flush = () => {
    timer = undefined;
    const topics = pending;
    pending = new Set();
    if (topics.size) emit({ kind: "change", topics });
  };
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
    pending = new Set();
  };
  const receive = (event: StreamEvent) => {
    if (event.kind === "change") {
      pending.add(event.topic);
      timer ??= setTimeout(flush, batchMs);
      return;
    }
    // Each view loads all its data, so the pending changes are in that load.
    clear();
    emit(event);
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      unsubscribe ??= stream.subscribe(receive);
      return () => {
        listeners.delete(listener);
        if (listeners.size || !unsubscribe) return;
        unsubscribe();
        unsubscribe = undefined;
        clear();
      };
    },
  };
}

// One EventSource for the page.
export function eventSourceChanges(url: string, { batchMs = CHANGE_BATCH_MS, retryMs = CHANGE_RETRY_MS } = {}): ChangeSource {
  return batchChanges(eventSourceStream(url, { retryMs }), batchMs);
}

// The stream of the shared worker, through the port of the tab. The tab sends start when a view listens, and
// stop when no view listens. When the worker fails, for example when its script does not load, the tab opens
// the stream itself.
function workerStream(worker: SharedWorker, url: string): Stream {
  const listeners = new Set<(event: StreamEvent) => void>();
  let inTab: { stream: Stream; unsubscribe?: () => void } | undefined;
  const emit = (event: StreamEvent) => {
    for (const listener of [...listeners]) listener(event);
  };
  const post = (message: PortMessage) => !inTab && worker.port.postMessage(message);
  worker.port.onmessage = ({ data }: MessageEvent<StreamEvent>) => emit(data);
  worker.addEventListener("error", () => {
    if (inTab) return;
    inTab = { stream: eventSourceStream(url) };
    if (listeners.size) inTab.unsubscribe = inTab.stream.subscribe(emit);
  });
  return {
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        if (inTab) inTab.unsubscribe = inTab.stream.subscribe(emit);
        else post("start");
      }
      return () => {
        if (!listeners.delete(listener) || listeners.size) return;
        post("stop");
        inTab?.unsubscribe?.();
        if (inTab) inTab.unsubscribe = undefined;
      };
    },
  };
}

// The stream of a page. The page closes the stream when it hides. When the page shows again from the cache of
// the browser, it sends lost and opens a new stream: the views load again, and the sign shows reconnecting
// until the new stream sends ready. The new stream can also send lost, and a second lost does not change
// the sign.
function pageStream(stream: Stream): Stream {
  const listeners = new Set<(event: StreamEvent) => void>();
  let unsubscribe: (() => void) | undefined;
  const emit = (event: StreamEvent) => {
    for (const listener of [...listeners]) listener(event);
  };
  addEventListener("pagehide", () => {
    unsubscribe?.();
    unsubscribe = undefined;
  });
  addEventListener("pageshow", (event) => {
    if (!event.persisted || !listeners.size || unsubscribe) return;
    emit({ kind: "lost" });
    unsubscribe = stream.subscribe(emit);
  });
  return {
    subscribe(listener) {
      listeners.add(listener);
      unsubscribe ??= stream.subscribe(emit);
      return () => {
        if (!listeners.delete(listener) || listeners.size) return;
        unsubscribe?.();
        unsubscribe = undefined;
      };
    },
  };
}

// The source of the app. A browser opens a maximum of 6 connections to a host over HTTP/1.1, for all its
// tabs, and each stream holds one. Thus one shared worker holds the stream for all the tabs, and each tab
// batches the changes. A browser with no SharedWorker, for example Chrome on Android, opens the stream in
// the tab.
export function pageChanges(): ChangeSource {
  if (typeof SharedWorker === "undefined") return batchChanges(pageStream(eventSourceStream(EVENTS_URL)));
  const worker = new SharedWorker(new URL("./changesWorker.ts", import.meta.url), { type: "module", name: "watchtower-changes" });
  return batchChanges(pageStream(workerStream(worker, EVENTS_URL)));
}

// The sign of the stream. live: ready came, and no error since. reconnecting: an error, no event for
// STREAM_IDLE_MS, or the wait before a new stream. offline: the browser is offline, or no ready came in the
// OFFLINE_MS after the start or after the first error.
export type StreamState = "live" | "reconnecting" | "offline";

// at: when live, the time of the last ready or change signal. Otherwise, the time the sign left live, or the
// start time before the first ready.
export type StreamStatus = { state: StreamState; at: number };

// With no ready for this long, the api or the network is down, not only one connection.
export const OFFLINE_MS = 30_000;

// The state of the stream of a source, from its ready and lost signals and from the online state of the
// browser. The source of the worker and the source of the tab send the same signals, so they give the same
// sign. Until the first ready, the stream is reconnecting. The listener gets each new state, and each ready
// or change while live.
export function watchStreamStatus(
  source: ChangeSource,
  listener: (status: StreamStatus) => void,
  { offlineMs = OFFLINE_MS } = {},
): () => void {
  let connected = false;
  let stale = false;
  let online = navigator.onLine;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last: StreamState | undefined;
  let signalAt = 0;
  let leftAt = Date.now();
  const state = (): StreamState => (!online || stale ? "offline" : connected ? "live" : "reconnecting");
  const send = (signal = false) => {
    const next = state();
    if (next === last && !(signal && next === "live")) return;
    if (last === "live" && next !== "live") leftAt = Date.now();
    last = next;
    listener({ state: next, at: next === "live" ? signalAt : leftAt });
  };
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stale = true;
      send();
    }, offlineMs);
  };
  const unsubscribe = source.subscribe((signal) => {
    if (signal.kind !== "lost") {
      signalAt = Date.now();
      if (signal.kind === "ready") {
        connected = true;
        stale = false;
        clearTimeout(timer);
      }
      return send(true);
    }
    // The wait for ready starts at the first error: more errors while the browser connects again do not
    // start it again.
    if (connected) wait();
    connected = false;
    send();
  });
  const update = () => {
    online = navigator.onLine;
    send();
  };
  addEventListener("online", update);
  addEventListener("offline", update);
  wait();
  send();
  return () => {
    unsubscribe();
    clearTimeout(timer);
    removeEventListener("online", update);
    removeEventListener("offline", update);
  };
}

// No signal: a view with topics loads on mount, then after each FALLBACK_LOAD_MS with no load. The app
// gives the source of /events.
const silent: ChangeSource = { subscribe: () => () => {} };

const ChangesContext = createContext<ChangeSource>(silent);

export function ChangesProvider({ source, children }: { source: ChangeSource; children: ReactNode }) {
  return <ChangesContext value={source}>{children}</ChangesContext>;
}

export function useChanges(): ChangeSource {
  return useContext(ChangesContext);
}

export function useStreamStatus(): StreamStatus {
  const source = useChanges();
  const [status, setStatus] = useState<StreamStatus>(() => ({ state: "reconnecting", at: Date.now() }));
  useEffect(() => watchStreamStatus(source, setStatus), [source]);
  return status;
}
