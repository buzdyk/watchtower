import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ChangeSignal,
  type ChangeSource,
  eventSourceChanges,
  pageChanges,
  type StreamState,
  watchStreamStatus,
} from "./changes.tsx";
import { eventSourceStream, type StreamEvent, streamHub } from "./stream.ts";

// An EventSource that the test drives.
class FakeEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static all: FakeEventSource[] = [];
  readyState = FakeEventSource.CONNECTING;
  constructor(readonly url: string) {
    super();
    FakeEventSource.all.push(this);
  }
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
  send(type: string, data = "{}") {
    this.readyState = FakeEventSource.OPEN;
    this.dispatchEvent(new MessageEvent(type, { data }));
  }
  // closed: the browser does not connect again, for example after a 502.
  fail(closed = false) {
    this.readyState = closed ? FakeEventSource.CLOSED : FakeEventSource.CONNECTING;
    this.dispatchEvent(new Event("error"));
  }
}

const change = (topic: string) => JSON.stringify({ topic });
const topicsOf = (signal: ChangeSignal) => (signal.kind === "change" ? [...signal.topics].sort() : signal.kind);

// The listeners of a test, so the test can end them: the tab of a test then sends nothing on a later pagehide.
const subscriptions: (() => void)[] = [];

function listen(source: ChangeSource = eventSourceChanges("/_api/events")) {
  const signals: ChangeSignal[] = [];
  const unsubscribe = source.subscribe((signal) => signals.push(signal));
  subscriptions.push(unsubscribe);
  return { source, signals, unsubscribe, topics: () => signals.map(topicsOf) };
}

describe("eventSourceChanges", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.all = [];
    vi.stubGlobal("EventSource", FakeEventSource);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("opens one stream for all its listeners, and closes it after the last one goes", () => {
    const one = listen();
    const two = listen(one.source);
    expect(FakeEventSource.all.map((s) => s.url)).toEqual(["/_api/events"]);
    one.unsubscribe();
    expect(FakeEventSource.all[0]!.readyState).not.toBe(FakeEventSource.CLOSED);
    two.unsubscribe();
    expect(FakeEventSource.all[0]!.readyState).toBe(FakeEventSource.CLOSED);
    listen(one.source);
    expect(FakeEventSource.all).toHaveLength(2);
  });

  it("sends ready, and the changes of a transaction as one signal", () => {
    const { topics } = listen();
    const stream = FakeEventSource.all[0]!;
    stream.send("ready");
    stream.send("change", change("watches"));
    stream.send("change", change("runs"));
    stream.send("change", change("watches"));
    expect(topics()).toEqual(["ready"]);
    vi.advanceTimersByTime(50);
    expect(topics()).toEqual(["ready", ["runs", "watches"]]);
    stream.send("change", change("questions"));
    vi.advanceTimersByTime(50);
    expect(topics()).toEqual(["ready", ["runs", "watches"], ["questions"]]);
  });

  it("drops the pending changes on ready: the views load all their data", () => {
    const { topics } = listen();
    const stream = FakeEventSource.all[0]!;
    stream.send("change", change("watches"));
    stream.send("ready");
    vi.advanceTimersByTime(50);
    expect(topics()).toEqual(["ready"]);
  });

  it("ignores a change that is not JSON", () => {
    const { topics } = listen();
    FakeEventSource.all[0]!.send("change", "not json");
    vi.advanceTimersByTime(50);
    expect(topics()).toEqual([]);
  });

  it("sends lost on an error, and leaves a stream that the browser opens again", () => {
    const { topics } = listen();
    FakeEventSource.all[0]!.fail();
    expect(topics()).toEqual(["lost"]);
    vi.advanceTimersByTime(3000);
    FakeEventSource.all[0]!.send("ready");
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(15_000);
      FakeEventSource.all[0]!.send("ping");
    }
    expect(FakeEventSource.all).toHaveLength(1);
    expect(topics()).toEqual(["lost", "ready"]);
  });

  // The api sends a ping each 15 s. The connection to the proxy can stay open after the api stops, with no
  // error: the app knows the dead stream when no event comes for 30 s.
  it("closes a stream with no event for 30 s, sends lost, and opens a new one after 5 s", () => {
    const { topics } = listen();
    const stream = FakeEventSource.all[0]!;
    stream.send("ready");
    vi.advanceTimersByTime(29_999);
    expect(topics()).toEqual(["ready"]);
    expect(stream.readyState).toBe(FakeEventSource.OPEN);
    vi.advanceTimersByTime(1);
    expect(topics()).toEqual(["ready", "lost"]);
    expect(stream.readyState).toBe(FakeEventSource.CLOSED);
    vi.advanceTimersByTime(4999);
    expect(FakeEventSource.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.all).toHaveLength(2);
    FakeEventSource.all[1]!.send("ready");
    expect(topics()).toEqual(["ready", "lost", "ready"]);
  });

  it("starts the wait again on ready, so a slow connect is not dead", () => {
    const { topics } = listen();
    const stream = FakeEventSource.all[0]!;
    vi.advanceTimersByTime(20_000);
    stream.send("ready");
    vi.advanceTimersByTime(15_000);
    stream.send("ping");
    vi.advanceTimersByTime(15_000);
    expect(topics()).toEqual(["ready"]);
    expect(stream.readyState).toBe(FakeEventSource.OPEN);
  });

  it("stops the wait when the browser closes the stream, so only one new stream opens", () => {
    const { topics } = listen();
    FakeEventSource.all[0]!.send("ready");
    vi.advanceTimersByTime(27_000);
    FakeEventSource.all[0]!.fail(true);
    vi.advanceTimersByTime(10_000);
    expect(FakeEventSource.all).toHaveLength(2);
    expect(topics()).toEqual(["ready", "lost"]);
  });

  it("keeps a stream that sends a ping each 15 s, and sends no signal for a ping", () => {
    const { topics } = listen();
    const stream = FakeEventSource.all[0]!;
    stream.send("ready");
    for (let i = 0; i < 8; i++) {
      vi.advanceTimersByTime(15_000);
      stream.send("ping");
    }
    // A change also counts as an event.
    vi.advanceTimersByTime(15_000);
    stream.send("change", change("runs"));
    vi.advanceTimersByTime(29_999);
    expect(topics()).toEqual(["ready", ["runs"]]);
    expect(FakeEventSource.all).toHaveLength(1);
    expect(stream.readyState).toBe(FakeEventSource.OPEN);
  });

  it("closes a stream that sends no ready for 30 s, and opens a new one after 5 s", () => {
    const { topics } = listen();
    vi.advanceTimersByTime(30_000);
    expect(topics()).toEqual(["lost"]);
    expect(FakeEventSource.all[0]!.readyState).toBe(FakeEventSource.CLOSED);
    vi.advanceTimersByTime(5000);
    expect(FakeEventSource.all).toHaveLength(2);
  });

  it("stops the wait for an event when the last listener goes", () => {
    const { topics, unsubscribe } = listen();
    FakeEventSource.all[0]!.send("ready");
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(topics()).toEqual(["ready"]);
    expect(FakeEventSource.all).toHaveLength(1);
  });

  it("opens a new stream after a wait when the browser closed the last one", () => {
    const { topics, unsubscribe } = listen();
    FakeEventSource.all[0]!.fail(true);
    expect(topics()).toEqual(["lost"]);
    vi.advanceTimersByTime(4999);
    expect(FakeEventSource.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.all).toHaveLength(2);
    FakeEventSource.all[1]!.send("ready");
    expect(topics()).toEqual(["lost", "ready"]);

    // No new stream after the last listener goes.
    FakeEventSource.all[1]!.fail(true);
    unsubscribe();
    vi.advanceTimersByTime(60_000);
    expect(FakeEventSource.all).toHaveLength(2);
  });
});

// The states of the sign of a source, and the time of each.
function watchStates(source: ChangeSource) {
  const statuses: { state: StreamState; at: number }[] = [];
  subscriptions.push(watchStreamStatus(source, (status) => statuses.push(status)));
  return { statuses, states: () => statuses.map((s) => s.state), last: () => statuses.at(-1)! };
}

describe("watchStreamStatus", () => {
  const start = Date.parse("2026-11-09T09:00:00Z");

  // A source that the test drives with signals.
  function signals() {
    const listeners = new Set<(signal: ChangeSignal) => void>();
    return {
      subscribe(listener: (signal: ChangeSignal) => void) {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      send: (signal: ChangeSignal) => listeners.forEach((listener) => listener(signal)),
    };
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-11-09T09:00:00Z") });
    FakeEventSource.all = [];
    vi.stubGlobal("EventSource", FakeEventSource);
  });
  afterEach(() => {
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is live when ready came and the stream is open, with the time of the last ready", () => {
    const { states, last } = watchStates(eventSourceChanges("/_api/events"));
    expect(states()).toEqual(["reconnecting"]);
    vi.advanceTimersByTime(1000);
    FakeEventSource.all[0]!.send("ready");
    expect(last()).toEqual({ state: "live", at: Date.parse("2026-11-09T09:00:01Z") });
    // A change keeps the sign, and gives the time of the batch; a new ready gives its time.
    FakeEventSource.all[0]!.send("change", change("runs"));
    vi.advanceTimersByTime(50);
    expect(states()).toEqual(["reconnecting", "live", "live"]);
    expect(last()).toEqual({ state: "live", at: Date.parse("2026-11-09T09:00:01.050Z") });
    vi.advanceTimersByTime(60_000);
    FakeEventSource.all[0]!.send("ready");
    expect(last()).toEqual({ state: "live", at: Date.parse("2026-11-09T09:01:01.050Z") });
  });

  it("gives the time of the last change while live", () => {
    const source = signals();
    const { last } = watchStates(source);
    source.send({ kind: "ready" });
    vi.advanceTimersByTime(60_000);
    source.send({ kind: "change", topics: new Set(["runs"]) });
    expect(last()).toEqual({ state: "live", at: start + 60_000 });
  });

  it("keeps the time of the last ready when the browser goes offline and online again with no error", () => {
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const source = signals();
    const { statuses } = watchStates(source);
    source.send({ kind: "ready" });
    vi.advanceTimersByTime(10_000);
    onLine.mockReturnValue(false);
    dispatchEvent(new Event("offline"));
    vi.advanceTimersByTime(10_000);
    onLine.mockReturnValue(true);
    dispatchEvent(new Event("online"));
    expect(statuses).toEqual([
      { state: "reconnecting", at: start },
      { state: "live", at: start },
      { state: "offline", at: start + 10_000 },
      { state: "live", at: start },
    ]);
  });

  it("keeps the time of offline when a ready comes while the browser is offline", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const source = signals();
    const { statuses } = watchStates(source);
    vi.advanceTimersByTime(10_000);
    source.send({ kind: "ready" });
    vi.advanceTimersByTime(10_000);
    source.send({ kind: "change", topics: new Set(["runs"]) });
    expect(statuses).toEqual([{ state: "offline", at: start }]);
  });

  it("gives the time of the error when it is offline after 30 s with no ready", () => {
    const source = signals();
    const { statuses } = watchStates(source);
    source.send({ kind: "ready" });
    vi.advanceTimersByTime(60_000);
    source.send({ kind: "lost" });
    vi.advanceTimersByTime(10_000);
    source.send({ kind: "lost" });
    vi.advanceTimersByTime(20_000);
    expect(statuses).toEqual([
      { state: "reconnecting", at: start },
      { state: "live", at: start },
      { state: "reconnecting", at: start + 60_000 },
      { state: "offline", at: start + 60_000 },
    ]);
  });

  it("is reconnecting on an error, and while it waits 5 s to open a closed stream", () => {
    const { states } = watchStates(eventSourceChanges("/_api/events"));
    FakeEventSource.all[0]!.send("ready");
    FakeEventSource.all[0]!.fail();
    expect(states()).toEqual(["reconnecting", "live", "reconnecting"]);
    FakeEventSource.all[0]!.send("ready");
    FakeEventSource.all[0]!.fail(true);
    vi.advanceTimersByTime(4999);
    expect(FakeEventSource.all).toHaveLength(1);
    expect(states().at(-1)).toBe("reconnecting");
    vi.advanceTimersByTime(1);
    FakeEventSource.all[1]!.send("ready");
    expect(states()).toEqual(["reconnecting", "live", "reconnecting", "live", "reconnecting", "live"]);
  });

  it("is offline when the browser is offline, and gets the state of the stream back when it is online", () => {
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { states } = watchStates(eventSourceChanges("/_api/events"));
    expect(states()).toEqual(["offline"]);
    FakeEventSource.all[0]!.send("ready");
    expect(states()).toEqual(["offline"]);
    onLine.mockReturnValue(true);
    dispatchEvent(new Event("online"));
    expect(states().at(-1)).toBe("live");
    onLine.mockReturnValue(false);
    dispatchEvent(new Event("offline"));
    expect(states().at(-1)).toBe("offline");
  });

  it("is offline when no ready came for 30 s, also while the stream fails again and again", () => {
    const { states } = watchStates(eventSourceChanges("/_api/events"));
    vi.advanceTimersByTime(29_999);
    expect(states()).toEqual(["reconnecting"]);
    vi.advanceTimersByTime(1);
    expect(states()).toEqual(["reconnecting", "offline"]);
    FakeEventSource.all[0]!.send("ready");
    expect(states().at(-1)).toBe("live");

    // The browser closes the stream each time, and the app opens a new one after 5 s: the 30 s count from
    // the first error.
    for (let i = 0; i < 6; i++) {
      FakeEventSource.all.at(-1)!.fail(true);
      expect(states().at(-1)).toBe("reconnecting");
      vi.advanceTimersByTime(5000);
    }
    expect(states().at(-1)).toBe("offline");
    FakeEventSource.all.at(-1)!.send("ready");
    expect(states().at(-1)).toBe("live");
  });

  it("is reconnecting when the stream sends no event for 30 s, and live again on the ready of the new stream", () => {
    const { states, last } = watchStates(eventSourceChanges("/_api/events"));
    FakeEventSource.all[0]!.send("ready");
    vi.advanceTimersByTime(31_000);
    expect(states()).toEqual(["reconnecting", "live", "reconnecting"]);
    expect(FakeEventSource.all[0]!.readyState).toBe(FakeEventSource.CLOSED);
    vi.advanceTimersByTime(4000);
    expect(FakeEventSource.all).toHaveLength(2);
    FakeEventSource.all[1]!.send("ready");
    expect(last()).toEqual({ state: "live", at: start + 35_000 });
  });

  it("stays live with the time of the last ready while a ping comes each 15 s", () => {
    const { statuses } = watchStates(eventSourceChanges("/_api/events"));
    FakeEventSource.all[0]!.send("ready");
    for (let i = 0; i < 8; i++) {
      vi.advanceTimersByTime(15_000);
      FakeEventSource.all[0]!.send("ping");
    }
    expect(statuses).toEqual([
      { state: "reconnecting", at: start },
      { state: "live", at: start },
    ]);
    expect(FakeEventSource.all).toHaveLength(1);
  });

  it("stops its timer and its listeners when it ends", () => {
    const { states } = watchStates(eventSourceChanges("/_api/events"));
    subscriptions.pop()!();
    expect(FakeEventSource.all[0]!.readyState).toBe(FakeEventSource.CLOSED);
    vi.advanceTimersByTime(60_000);
    dispatchEvent(new Event("offline"));
    expect(states()).toEqual(["reconnecting"]);
  });
});

// One end of a MessageChannel that the test drives. A message reaches the other end at once.
class FakePort extends EventTarget {
  other!: FakePort;
  onmessage: ((event: MessageEvent) => void) | null = null;
  postMessage(data: unknown) {
    this.other.onmessage?.(new MessageEvent("message", { data }));
  }
  // The tab of the port goes.
  close() {
    this.other.dispatchEvent(new Event("close"));
  }
  static pair() {
    const tab = new FakePort();
    const worker = new FakePort();
    tab.other = worker;
    worker.other = tab;
    return { tab, worker };
  }
}

// A port of the worker, as a tab sees it: the events that the worker sends to it.
function tabPort(hub: ReturnType<typeof streamHub>) {
  const { tab, worker } = FakePort.pair();
  hub.connect(worker as unknown as MessagePort);
  const events: string[] = [];
  tab.onmessage = ({ data }: MessageEvent<StreamEvent>) => events.push(data.kind === "change" ? data.topic : data.kind);
  return { port: tab, events, start: () => tab.postMessage("start"), stop: () => tab.postMessage("stop") };
}

describe("streamHub", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.all = [];
    vi.stubGlobal("EventSource", FakeEventSource);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("opens one stream for two ports, and sends ready, lost and each change to both", () => {
    const hub = streamHub(eventSourceStream("/_api/events"));
    const one = tabPort(hub);
    const two = tabPort(hub);
    expect(FakeEventSource.all).toHaveLength(0);
    one.start();
    two.start();
    expect(FakeEventSource.all.map((s) => s.url)).toEqual(["/_api/events"]);
    const stream = FakeEventSource.all[0]!;
    stream.send("ready");
    stream.send("change", change("watches"));
    stream.fail();
    expect(one.events).toEqual(["ready", "watches", "lost"]);
    expect(two.events).toEqual(["ready", "watches", "lost"]);
  });

  it("sends nothing to a port that starts while the first connection opens, until ready", () => {
    const hub = streamHub(eventSourceStream("/_api/events"));
    const one = tabPort(hub);
    one.start();
    const stream = FakeEventSource.all[0]!;
    const early = tabPort(hub);
    early.start();
    expect(early.events).toEqual([]);
    stream.send("ready");
    expect(early.events).toEqual(["ready"]);

    // The last stop clears the error: the next stream opens with no lost.
    stream.fail();
    one.stop();
    early.stop();
    one.start();
    const next = tabPort(hub);
    next.start();
    expect(next.events).toEqual([]);
    FakeEventSource.all[1]!.send("ready");
    expect(next.events).toEqual(["ready"]);
  });

  it("sends ready at once to a port that starts while the stream is open", () => {
    const hub = streamHub(eventSourceStream("/_api/events"));
    const one = tabPort(hub);
    one.start();
    const stream = FakeEventSource.all[0]!;
    stream.send("ready");

    const late = tabPort(hub);
    late.start();
    expect(late.events).toEqual(["ready"]);
    expect(FakeEventSource.all).toHaveLength(1);
  });

  it("sends lost at once to a port that starts after an error", () => {
    const hub = streamHub(eventSourceStream("/_api/events"));
    const one = tabPort(hub);
    one.start();
    const stream = FakeEventSource.all[0]!;
    stream.send("ready");
    stream.fail();

    // For example, a tab that shows again from the cache of the browser: its views load, and its sign is not live.
    const back = tabPort(hub);
    back.start();
    expect(back.events).toEqual(["lost"]);
    stream.send("ready");
    expect(back.events).toEqual(["lost", "ready"]);
    expect(FakeEventSource.all).toHaveLength(1);
  });

  it("closes the stream after the last port stops or goes, and opens a new one on the next start", () => {
    const hub = streamHub(eventSourceStream("/_api/events"));
    const one = tabPort(hub);
    const two = tabPort(hub);
    one.start();
    two.start();
    FakeEventSource.all[0]!.send("ready");
    one.stop();
    expect(FakeEventSource.all[0]!.readyState).not.toBe(FakeEventSource.CLOSED);
    two.port.close();
    expect(FakeEventSource.all[0]!.readyState).toBe(FakeEventSource.CLOSED);

    // The new stream is not open yet, so the port waits for its ready.
    one.start();
    expect(FakeEventSource.all).toHaveLength(2);
    expect(one.events).toEqual(["ready"]);
    FakeEventSource.all[1]!.send("ready");
    expect(one.events).toEqual(["ready", "ready"]);
  });
});

describe("pageChanges", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.all = [];
    vi.stubGlobal("EventSource", FakeEventSource);
  });
  afterEach(() => {
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // A SharedWorker that runs the hub of the worker in the test: each tab gets a port to one hub.
  function stubSharedWorker() {
    const hub = streamHub(eventSourceStream("/_api/events"));
    const made: { url: string; options?: WorkerOptions }[] = [];
    const errors: (() => void)[] = [];
    vi.stubGlobal(
      "SharedWorker",
      class {
        readonly port: FakePort;
        readonly addEventListener = (type: string, listener: () => void) => type === "error" && errors.push(listener);
        constructor(url: URL, options?: WorkerOptions) {
          made.push({ url: url.href, options });
          const { tab, worker } = FakePort.pair();
          hub.connect(worker as unknown as MessagePort);
          this.port = tab;
        }
      },
    );
    return Object.assign(made, { hub, fail: () => errors.forEach((listener) => listener()) });
  }

  it("shares one stream of the worker between two tabs, and each tab batches the changes", () => {
    const made = stubSharedWorker();
    const one = listen(pageChanges());
    const two = listen(pageChanges());
    expect(made.map((w) => [new URL(w.url).pathname.split("/").pop(), w.options])).toEqual([
      ["changesWorker.ts", { type: "module", name: "watchtower-changes" }],
      ["changesWorker.ts", { type: "module", name: "watchtower-changes" }],
    ]);
    expect(FakeEventSource.all).toHaveLength(1);
    const stream = FakeEventSource.all[0]!;
    stream.send("ready");
    stream.send("change", change("watches"));
    stream.send("change", change("runs"));
    vi.advanceTimersByTime(50);
    stream.fail();
    expect(one.topics()).toEqual(["ready", ["runs", "watches"], "lost"]);
    expect(two.topics()).toEqual(["ready", ["runs", "watches"], "lost"]);

    // A view that mounts later in a tab loads on the lost or the ready of the worker.
    const three = listen(pageChanges());
    expect(three.topics()).toEqual(["lost"]);
    stream.send("ready");
    const four = listen(pageChanges());
    expect(four.topics()).toEqual(["ready"]);
    expect(FakeEventSource.all).toHaveLength(1);
  });

  it("stops the port of a tab on pagehide, and starts it again when the tab shows from the cache", () => {
    stubSharedWorker();
    const { topics } = listen(pageChanges());
    FakeEventSource.all[0]!.send("ready");
    dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    expect(FakeEventSource.all[0]!.readyState).toBe(FakeEventSource.CLOSED);
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(FakeEventSource.all).toHaveLength(2);
    FakeEventSource.all[1]!.send("ready");
    expect(topics()).toEqual(["ready", "lost", "ready"]);
  });

  it("gives a tab that shows again from the cache on a new stream the sign Reconnecting until ready", () => {
    stubSharedWorker();
    const tab = watchStates(pageChanges());
    FakeEventSource.all[0]!.send("ready");
    dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(FakeEventSource.all).toHaveLength(2);
    expect(tab.states()).toEqual(["reconnecting", "live", "reconnecting"]);
    // The new stream hangs: the sign goes offline after the wait.
    vi.advanceTimersByTime(30_000);
    expect(tab.last().state).toBe("offline");
    FakeEventSource.all[1]!.send("ready");
    expect(tab.last().state).toBe("live");
  });

  it("opens no new stream after pagehide, also after the wait for an event", () => {
    vi.stubGlobal("SharedWorker", undefined);
    const { topics } = listen(pageChanges());
    FakeEventSource.all[0]!.send("ready");
    dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(FakeEventSource.all).toHaveLength(1);
    expect(topics()).toEqual(["ready"]);
  });

  it("closes the stream of the worker when no event comes for 30 s, and each tab gets lost", () => {
    stubSharedWorker();
    const one = listen(pageChanges());
    const two = listen(pageChanges());
    FakeEventSource.all[0]!.send("ready");
    vi.advanceTimersByTime(15_000);
    FakeEventSource.all[0]!.send("ping");
    vi.advanceTimersByTime(30_000);
    expect(FakeEventSource.all[0]!.readyState).toBe(FakeEventSource.CLOSED);
    expect(one.topics()).toEqual(["ready", "lost"]);
    expect(two.topics()).toEqual(["ready", "lost"]);
    vi.advanceTimersByTime(5000);
    expect(FakeEventSource.all).toHaveLength(2);
  });

  it("closes the stream of the tab on pagehide, and opens a new one when the tab shows from the cache", () => {
    vi.stubGlobal("SharedWorker", undefined);
    const { topics } = listen(pageChanges());
    const tab = watchStates(pageChanges());
    FakeEventSource.all[0]!.send("ready");
    FakeEventSource.all[1]!.send("ready");
    dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    expect(FakeEventSource.all.map((s) => s.readyState)).toEqual([FakeEventSource.CLOSED, FakeEventSource.CLOSED]);
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(FakeEventSource.all).toHaveLength(4);
    expect(topics()).toEqual(["ready", "lost"]);
    expect(tab.states()).toEqual(["reconnecting", "live", "reconnecting"]);
    FakeEventSource.all[2]!.send("ready");
    expect(topics()).toEqual(["ready", "lost", "ready"]);
  });

  it("opens the stream in the tab when the worker fails, and closes it after the last view goes", () => {
    const worker = stubSharedWorker();
    const { topics, unsubscribe } = listen(pageChanges());
    expect(FakeEventSource.all).toHaveLength(1);
    FakeEventSource.all[0]!.close();
    worker.fail();
    expect(FakeEventSource.all).toHaveLength(2);
    FakeEventSource.all[1]!.send("ready");
    expect(topics()).toEqual(["ready"]);
    unsubscribe();
    expect(FakeEventSource.all[1]!.readyState).toBe(FakeEventSource.CLOSED);
  });

  it("gives the same sign from the stream of the worker as from the stream of the tab", () => {
    const drive = () => {
      const stream = FakeEventSource.all.at(-1)!;
      stream.send("ready");
      stream.fail();
      stream.send("ready");
      stream.fail(true);
      vi.advanceTimersByTime(30_000);
    };
    stubSharedWorker();
    const worker = watchStates(pageChanges());
    drive();
    vi.stubGlobal("SharedWorker", undefined);
    const tab = watchStates(pageChanges());
    drive();
    expect(worker.states()).toEqual(["reconnecting", "live", "reconnecting", "live", "reconnecting", "offline"]);
    expect(tab.states()).toEqual(worker.states());
  });

  it("gives a tab that shows again from the cache the sign of a stream that failed while the tab was hidden", () => {
    const { hub } = stubSharedWorker();
    // Tab A holds the stream open while tab B is in the cache of the browser.
    tabPort(hub).start();
    const b = watchStates(pageChanges());
    const stream = FakeEventSource.all[0]!;
    stream.send("ready");
    expect(b.last().state).toBe("live");
    dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    stream.fail();
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(b.last().state).toBe("reconnecting");
  });

  it("opens the stream in each tab when the browser has no SharedWorker", () => {
    vi.stubGlobal("SharedWorker", undefined);
    const one = listen(pageChanges());
    listen(pageChanges());
    expect(FakeEventSource.all.map((s) => s.url)).toEqual(["/_api/events", "/_api/events"]);
    FakeEventSource.all[0]!.send("ready");
    expect(one.topics()).toEqual(["ready"]);
  });
});
