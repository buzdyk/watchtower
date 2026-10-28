import { createContext, useContext, type ReactNode } from "react";
import type { ChangeEvent, ChangeTopic } from "@watchtower/contract";

// What the stream of GET /events tells a view. ready: a new connection, so load all the data again, because
// changes can be missed. lost: the stream failed, so load all the data again, and show the error of a
// load when the api is down. change: the tables that changed since the last signal.
export type ChangeSignal = { kind: "ready" } | { kind: "lost" } | { kind: "change"; topics: ReadonlySet<ChangeTopic> };

export type ChangeSource = { subscribe(listener: (signal: ChangeSignal) => void): () => void };

// The changes that a transaction makes come as one change event for each table. The source waits this
// long after the first one, then sends them all as one signal, so a view loads once for the transaction.
export const CHANGE_BATCH_MS = 50;

// The wait before a new EventSource, when the browser closed the last one: it does not connect again after
// a response that is not a stream, for example a 502 of the proxy while the api is down.
export const CHANGE_RETRY_MS = 5000;

// One EventSource for the page, open while a view listens. The browser connects again after a drop, and
// the api then sends ready. The proxy of the web app adds the token: EventSource cannot send a header.
export function eventSourceChanges(url: string, { batchMs = CHANGE_BATCH_MS, retryMs = CHANGE_RETRY_MS } = {}): ChangeSource {
  const listeners = new Set<(signal: ChangeSignal) => void>();
  let source: EventSource | null = null;
  let pending = new Set<ChangeTopic>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const emit = (signal: ChangeSignal) => {
    for (const listener of [...listeners]) listener(signal);
  };
  const flush = () => {
    timer = undefined;
    const topics = pending;
    pending = new Set();
    if (topics.size) emit({ kind: "change", topics });
  };
  // Each view loads all its data, so the pending changes are in that load.
  const reload = (signal: ChangeSignal) => {
    clearTimeout(timer);
    timer = undefined;
    pending = new Set();
    emit(signal);
  };
  const open = () => {
    retry = undefined;
    const current = new EventSource(url);
    source = current;
    current.addEventListener("ready", () => reload({ kind: "ready" }));
    current.addEventListener("error", () => {
      reload({ kind: "lost" });
      if (current.readyState === EventSource.CLOSED && source === current) retry = setTimeout(open, retryMs);
    });
    current.addEventListener("change", (event) => {
      let topic: ChangeTopic;
      try {
        topic = (JSON.parse((event as MessageEvent<string>).data) as ChangeEvent).topic;
      } catch {
        return;
      }
      pending.add(topic);
      timer ??= setTimeout(flush, batchMs);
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
        clearTimeout(timer);
        timer = undefined;
        pending = new Set();
      };
    },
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
